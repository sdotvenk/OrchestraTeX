use std::path::Path;
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::AppHandle;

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

pub(crate) async fn respond(app: &AppHandle, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let result = async {
        if request.method() != Method::GET {
            return Err(StatusCode::METHOD_NOT_ALLOWED);
        }
        let encoded = request.uri().path().strip_prefix('/').unwrap_or_default();
        let path = percent_encoding::percent_decode_str(encoded)
            .decode_utf8()
            .map_err(|_| StatusCode::BAD_REQUEST)?;
        let path = Path::new(path.as_ref());
        let mime = mime_type(path).ok_or(StatusCode::UNSUPPORTED_MEDIA_TYPE)?;
        let bytes = super::fs::read_project_asset(app, path)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
        Ok::<_, StatusCode>((mime, bytes))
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
        Ok((mime, bytes)) => {
            response = response.header(header::CONTENT_TYPE, mime);
            bytes
        }
        Err(status) => {
            response = response.status(status);
            Vec::new()
        }
    };
    response.body(body).expect("valid project asset response")
}
