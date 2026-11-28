use std::io::ErrorKind;
use std::path::Path;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::AppHandle;
use tokio::io::AsyncReadExt;

pub(crate) const MAX_PROJECT_ASSET_BYTES: u64 = 25 * 1024 * 1024;

fn mime_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "bmp" => Some("image/bmp"),
        "gif" => Some("image/gif"),
        "ico" => Some("image/x-icon"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "svg" => Some("image/svg+xml"),
        "webp" => Some("image/webp"),
        "pdf" => Some("application/pdf"),
        _ => None,
    }
}

fn format_size_limit_error(max_bytes: u64, actual_bytes: u64) -> String {
    const MIB: u64 = 1024 * 1024;
    if max_bytes.is_multiple_of(MIB) {
        format!(
            "Asset exceeds the {} MB preview limit ({actual_bytes} bytes)",
            max_bytes / MIB
        )
    } else {
        format!("Asset exceeds the {max_bytes}-byte preview limit ({actual_bytes} bytes)")
    }
}

pub(crate) async fn read_asset_file_capped(
    root: &Path,
    relative: &Path,
    max_bytes: u64,
    head_only: bool,
) -> Result<(u64, Vec<u8>), (StatusCode, String)> {
    let root = root.to_path_buf();
    let relative = relative.to_path_buf();
    let file =
        tokio::task::spawn_blocking(move || super::fs::open_project_regular_file(&root, &relative))
            .await
            .map_err(|error| (StatusCode::FORBIDDEN, error.to_string()))?
            .map(|file| tokio::fs::File::from_std(file.into_std()))
            .map_err(|error| {
                let status = if error.kind() == ErrorKind::NotFound {
                    StatusCode::NOT_FOUND
                } else {
                    StatusCode::FORBIDDEN
                };
                (status, error.to_string())
            })?;
    let meta = file
        .metadata()
        .await
        .map_err(|error| (StatusCode::FORBIDDEN, error.to_string()))?;
    if !meta.is_file() {
        return Err((
            StatusCode::FORBIDDEN,
            "Asset must be a regular file".to_string(),
        ));
    }
    let len = meta.len();
    if len > max_bytes {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            format_size_limit_error(max_bytes, len),
        ));
    }
    if head_only {
        return Ok((len, Vec::new()));
    }

    let mut bytes = Vec::with_capacity(usize::try_from(len).unwrap_or(0));
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| (StatusCode::FORBIDDEN, error.to_string()))?;
    if bytes.len() as u64 > max_bytes {
        return Err((
            StatusCode::PAYLOAD_TOO_LARGE,
            format_size_limit_error(max_bytes, bytes.len() as u64),
        ));
    }
    Ok((bytes.len() as u64, bytes))
}

pub(crate) async fn respond(app: &AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let is_head = request.method() == Method::HEAD;
    let result = async {
        if request.method() != Method::GET && !is_head {
            return Err((StatusCode::METHOD_NOT_ALLOWED, "Method not allowed".into()));
        }
        let encoded = request.uri().path().strip_prefix('/').unwrap_or_default();
        let path = percent_encoding::percent_decode_str(encoded)
            .decode_utf8()
            .map_err(|_| {
                (
                    StatusCode::BAD_REQUEST,
                    "Invalid asset path encoding".into(),
                )
            })?;
        let path = Path::new(path.as_ref());
        let mime = mime_type(path).ok_or_else(|| {
            (
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Unsupported asset media type".into(),
            )
        })?;
        let (root, relative) = super::fs::resolve_project_asset_path(app, path)
            .await
            .map_err(|error| (StatusCode::FORBIDDEN, error))?;
        let (len, bytes) =
            read_asset_file_capped(&root, &relative, MAX_PROJECT_ASSET_BYTES, is_head).await?;
        Ok::<_, (StatusCode, String)>((mime, len, bytes))
    }
    .await;

    let mut response = Response::builder()
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "sandbox; default-src 'none'",
        );
    let body = match result {
        Ok((mime, len, bytes)) => {
            response = response
                .header(header::CONTENT_TYPE, mime)
                .header(header::CONTENT_LENGTH, len.to_string());
            bytes
        }
        Err((status, message)) => {
            response = response
                .status(status)
                .header(header::CONTENT_TYPE, "text/plain; charset=utf-8");
            if is_head {
                Vec::new()
            } else {
                message.into_bytes()
            }
        }
    };
    response.body(body).expect("valid project asset response")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[cfg(unix)]
    #[tokio::test]
    async fn get_and_head_reject_symlinks() {
        let dir = TempDir::new().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let outside = TempDir::new().unwrap();
        std::fs::write(outside.path().join("private.png"), b"private").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("link")).unwrap();
        for head in [true, false] {
            assert!(
                read_asset_file_capped(&root, Path::new("link/private.png"), 64, head)
                    .await
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn refuses_assets_above_size_cap_before_reading() {
        let dir = TempDir::new().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let file_path = dir.path().join("huge.png");
        let file = std::fs::File::create(&file_path).unwrap();
        // Set a sparse file size larger than the cap so the test verifies metadata rejection
        // without needing to allocate 25+ MB on disk.
        file.set_len(MAX_PROJECT_ASSET_BYTES + 1).unwrap();

        let err = read_asset_file_capped(
            &root,
            Path::new(file_path.file_name().unwrap()),
            MAX_PROJECT_ASSET_BYTES,
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(err.0, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(err.1.contains("25 MB"));

        let head_err = read_asset_file_capped(
            &root,
            Path::new(file_path.file_name().unwrap()),
            MAX_PROJECT_ASSET_BYTES,
            true,
        )
        .await
        .unwrap_err();
        assert_eq!(head_err.0, StatusCode::PAYLOAD_TOO_LARGE);
        assert!(head_err.1.contains("25 MB"));
    }

    #[tokio::test]
    async fn reads_assets_within_size_cap_and_supports_head() {
        let dir = TempDir::new().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let file_path = dir.path().join("small.png");
        std::fs::write(&file_path, b"png-bytes").unwrap();

        let (len, bytes) = read_asset_file_capped(
            &root,
            Path::new(file_path.file_name().unwrap()),
            MAX_PROJECT_ASSET_BYTES,
            false,
        )
        .await
        .unwrap();
        assert_eq!(len, 9);
        assert_eq!(bytes, b"png-bytes");

        let (head_len, head_bytes) = read_asset_file_capped(
            &root,
            Path::new(file_path.file_name().unwrap()),
            MAX_PROJECT_ASSET_BYTES,
            true,
        )
        .await
        .unwrap();
        assert_eq!(head_len, 9);
        assert!(head_bytes.is_empty());
    }
}
