use super::fs::{open_project_path, read_bounded_project_file, ProjectState};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{
    http::{header, Method, Request, Response, StatusCode},
    webview::{NewWindowResponse, WebviewWindowBuilder},
    AppHandle, Manager, UriSchemeContext, WebviewUrl, Wry,
};
use url::Url;
use uuid::Uuid;

#[cfg(target_os = "macos")]
mod interactive;

pub(crate) const SCHEME: &str = "html-artifact";
const WINDOW_PREFIX: &str = "artifact-";
const LIMIT: u64 = 5_000_000;
const MAX_WINDOWS: usize = 4;
const MAX_CACHED_BYTES: usize = 32 * 1024 * 1024;
const RENDERER: &str = include_str!("artifact_preview.js");

#[derive(Default)]
pub(crate) struct Previews(Mutex<HashMap<String, Preview>>, tokio::sync::Mutex<()>);

fn has_preview_capacity(previews: &HashMap<String, Preview>, bytes: usize) -> bool {
    previews.len() < MAX_WINDOWS
        && previews
            .values()
            .map(|entry| entry.content.len())
            .sum::<usize>()
            + bytes
            <= MAX_CACHED_BYTES
}

struct Preview {
    project: String,
    content: PreviewContent,
}

enum PreviewContent {
    Static {
        document: Box<[u8]>,
        nonce: Uuid,
    },
    #[cfg(target_os = "macos")]
    Interactive(std::sync::Arc<interactive::Snapshot>),
}

impl PreviewContent {
    fn len(&self) -> usize {
        match self {
            Self::Static { document, .. } => document.len(),
            #[cfg(target_os = "macos")]
            Self::Interactive(snapshot) => snapshot.len(),
        }
    }
}

fn artifact_url(label: &str) -> String {
    format!("{SCHEME}://localhost/{label}")
}

fn navigation_allowed(url: &Url, label: &str, windows: bool) -> bool {
    url.as_str() == artifact_url(label)
        || (windows && url.as_str() == format!("http://{SCHEME}.localhost/{label}"))
}

fn request_allowed(request: &Request<Vec<u8>>, label: &str) -> bool {
    label.starts_with(WINDOW_PREFIX)
        && request.method() == Method::GET
        && request.uri().scheme_str() == Some(SCHEME)
        && request
            .uri()
            .authority()
            .map(|authority| authority.as_str())
            == Some("localhost")
        && request.uri().path_and_query().map(|path| path.as_str())
            == Some(format!("/{label}").as_str())
}

fn validate_artifact(path: &Path) -> Result<(), String> {
    if !path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("html"))
        || path
            .components()
            .any(|component| component.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err("Select an HTML file in the current project".into());
    }
    Ok(())
}

fn read_artifact(project: &Path, path: &Path) -> Result<Vec<u8>, String> {
    validate_artifact(path)?;
    read_bounded_project_file(project, path, LIMIT)
}

fn preview_document(bytes: &[u8], nonce: Uuid) -> Vec<u8> {
    // The initial HTML parser sees artifact bytes only as text. The bundled
    // renderer parses this text in a detached template and rebuilds safe nodes.
    let source = String::from_utf8_lossy(bytes);
    let mut document = String::with_capacity(source.len() + RENDERER.len() + 512);
    document.push_str(
        "<!doctype html><html lang=en><meta charset=utf-8><title>HTML preview</title>\
         <style>body{margin:2rem;font:16px system-ui;overflow-wrap:anywhere}table{border-collapse:collapse}td,th{border:1px solid;padding:.4rem}pre{white-space:pre-wrap}</style>\
         <main id=preview></main><div hidden id=source>",
    );
    for character in source.chars() {
        match character {
            '&' => document.push_str("&amp;"),
            '<' => document.push_str("&lt;"),
            '>' => document.push_str("&gt;"),
            _ => document.push(character),
        }
    }
    document.push_str(&format!(
        "</div><script nonce=\"{nonce}\">{RENDERER}</script>"
    ));
    document.into_bytes()
}

fn response(
    previews: &Previews,
    current_project: Option<&str>,
    label: &str,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let builder = Response::builder()
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header("X-DNS-Prefetch-Control", "off");
    if request_allowed(request, label) {
        if let Ok(previews) = previews.0.lock() {
            if let Some(Preview {
                project,
                content: PreviewContent::Static { document, nonce },
            }) = previews.get(label)
            {
                if current_project == Some(project.as_str()) {
                    return builder
                        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
                        .header(
                            header::CONTENT_SECURITY_POLICY,
                            format!(
                                "sandbox allow-scripts; default-src 'none'; script-src 'nonce-{}'; \
                                 style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                                nonce
                            ),
                        )
                        .body(document.to_vec())
                        .expect("valid artifact response");
                }
            }
        }
    }
    builder
        .status(StatusCode::NOT_FOUND)
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; sandbox",
        )
        .body(Vec::new())
        .expect("valid empty response")
}

pub(crate) fn serve(
    ctx: UriSchemeContext<'_, Wry>,
    request: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let app = ctx.app_handle();
    let project_state = app.state::<Mutex<ProjectState>>();
    let project = project_state.lock().ok();
    response(
        &app.state::<Previews>(),
        project
            .as_ref()
            .and_then(|state| state.project_path.as_deref()),
        ctx.webview_label(),
        &request,
    )
}

pub(crate) fn close_other_projects(app: &AppHandle, project: &str) {
    let state = app.state::<Previews>();
    let Ok(mut previews) = state.0.lock() else {
        return;
    };
    let mut removed = Vec::new();
    previews.retain(|label, preview| {
        if preview.project == project {
            return true;
        }
        removed.push((
            label.clone(),
            matches!(preview.content, PreviewContent::Static { .. }),
        ));
        false
    });
    drop(previews);
    for (label, is_static) in removed {
        if is_static {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.destroy();
            }
        }
        #[cfg(target_os = "macos")]
        if !is_static {
            interactive::close(app, label);
        }
    }
}

pub(crate) fn remove_preview(app: &AppHandle, label: &str) {
    if !label.starts_with(WINDOW_PREFIX) {
        return;
    }
    if let Ok(mut previews) = app.state::<Previews>().0.lock() {
        previews.remove(label);
    }
}

#[tauri::command]
pub(crate) async fn html_artifact_scripts_available(app: AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    return interactive::available(&app).await;
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        false
    }
}

#[tauri::command]
pub(crate) async fn open_html_artifact(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    project_path: String,
    path: String,
    thread_id: Option<String>,
    run_scripts: Option<bool>,
) -> Result<(), String> {
    if open_project_path(&state)? != project_path {
        return Err("The active project changed".into());
    }
    let run_scripts = run_scripts.unwrap_or(false);
    if run_scripts && !html_artifact_scripts_available(app.clone()).await {
        return Err(
            "Scripted previews are unavailable on this system. Open a static preview instead."
                .into(),
        );
    }
    // Serialize construction to bound transient allocation as well as cached bytes.
    let previews = app.state::<Previews>();
    let _building = previews.1.lock().await;
    let has_slot = {
        let cached = previews.0.lock().map_err(|e| e.to_string())?;
        has_preview_capacity(&cached, 0)
    };
    if !has_slot {
        return Err("HTML preview capacity reached. Close another preview and try again.".into());
    }
    let read_root = match thread_id {
        Some(id) => super::agent::thread_workspace(&app, &project_path, &id).await?,
        None => PathBuf::from(&project_path),
    };
    let content = tokio::task::spawn_blocking(move || {
        let path = Path::new(&path);
        #[cfg(target_os = "macos")]
        if run_scripts {
            return interactive::Snapshot::read(&read_root, path)
                .map(|snapshot| PreviewContent::Interactive(std::sync::Arc::new(snapshot)));
        }
        let nonce = Uuid::new_v4();
        let bytes = read_artifact(&read_root, path)?;
        Ok::<_, String>(PreviewContent::Static {
            document: preview_document(&bytes, nonce).into_boxed_slice(),
            nonce,
        })
    })
    .await
    .map_err(|error| error.to_string())??;

    let label = format!("{WINDOW_PREFIX}{}", Uuid::new_v4());
    #[cfg(target_os = "macos")]
    let interactive = match &content {
        PreviewContent::Interactive(snapshot) => Some(snapshot.clone()),
        PreviewContent::Static { .. } => None,
    };
    {
        let current = state.lock().map_err(|error| error.to_string())?;
        if current.project_path.as_deref() != Some(project_path.as_str()) {
            return Err("The active project changed".into());
        }
        let mut cached = previews.0.lock().map_err(|error| error.to_string())?;
        if !has_preview_capacity(&cached, content.len()) {
            return Err(
                "HTML preview capacity reached. Close another preview and try again.".into(),
            );
        }
        cached.insert(
            label.clone(),
            Preview {
                project: project_path.clone(),
                content,
            },
        );
    }
    #[cfg(target_os = "macos")]
    if let Some(snapshot) = interactive {
        return interactive::open(&app, label, project_path, snapshot).await;
    }
    let url = Url::parse(&artifact_url(&label)).map_err(|error| error.to_string())?;
    let navigation_label = label.clone();
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::CustomProtocol(url))
        .title("HTML preview")
        .inner_size(850.0, 700.0)
        .visible(false)
        .incognito(true)
        .devtools(false)
        .disable_drag_drop_handler()
        .on_web_resource_request(|_, response| {
            *response = Response::builder()
                .status(StatusCode::NOT_FOUND)
                .body(std::borrow::Cow::Borrowed(&[][..]))
                .expect("valid empty response");
        })
        .on_navigation(move |url| navigation_allowed(url, &navigation_label, cfg!(windows)))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()
        .map_err(|error| {
            remove_preview(&app, &label);
            error.to_string()
        })?;

    if open_project_path(&state).as_deref() != Ok(project_path.as_str()) {
        let _ = window.destroy();
        return Err("The active project changed".into());
    }
    window.show().map_err(|error| {
        let _ = window.destroy();
        error.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const LABEL: &str = "artifact-first";

    #[test]
    fn preview_capacity_checks_windows_and_bytes() {
        let previews = HashMap::from_iter((0..MAX_WINDOWS).map(|idx| {
            (
                idx.to_string(),
                Preview {
                    project: "project".into(),
                    content: PreviewContent::Static {
                        document: Box::default(),
                        nonce: Uuid::nil(),
                    },
                },
            )
        }));
        assert!(!has_preview_capacity(&previews, 0));
        assert!(!has_preview_capacity(&HashMap::new(), MAX_CACHED_BYTES + 1));
        assert!(has_preview_capacity(&HashMap::new(), MAX_CACHED_BYTES));
    }

    #[test]
    fn navigation_accepts_only_the_current_window_address() {
        let allows =
            |url: &str, windows| navigation_allowed(&Url::parse(url).unwrap(), LABEL, windows);
        assert!(allows("html-artifact://localhost/artifact-first", false));
        assert!(allows(
            "http://html-artifact.localhost/artifact-first",
            true
        ));
        assert!(!allows(
            "http://html-artifact.localhost/artifact-first",
            false
        ));
        for url in [
            "https://example.com/artifact-first",
            "file:///artifact-first",
            "data:text/html,content",
            "javascript:alert(1)",
            "ipc://localhost/artifact-first",
            "tauri://localhost/artifact-first",
            "project-asset://localhost/artifact-first",
            "html-artifact://other/artifact-first",
            "html-artifact://localhost/artifact-second",
            "html-artifact://localhost/artifact-first?read=elsewhere",
            "html-artifact://localhost/artifact-first#fragment",
            "html-artifact://localhost:123/artifact-first",
        ] {
            assert!(!allows(url, true), "{url}");
        }
    }

    #[test]
    fn scheme_serves_only_the_bound_snapshot_in_the_active_project() {
        let nonce = Uuid::nil();
        let previews = Previews(
            Mutex::new(HashMap::from([(
                LABEL.to_owned(),
                Preview {
                    project: "project".into(),
                    content: PreviewContent::Static {
                        document: preview_document(
                            b"<h1>Report</h1></div><script>fetch('/private')</script>",
                            nonce,
                        )
                        .into_boxed_slice(),
                        nonce,
                    },
                },
            )])),
            Default::default(),
        );
        let request = |method: Method, uri: &str| {
            Request::builder()
                .method(method)
                .uri(uri)
                .body(Vec::new())
                .unwrap()
        };
        let exact = request(Method::GET, &artifact_url(LABEL));
        let served = response(&previews, Some("project"), LABEL, &exact);
        assert_eq!(served.status(), StatusCode::OK);
        let csp = served.headers()[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap();
        assert!(csp.contains("sandbox allow-scripts; default-src 'none'"));
        assert!(csp.contains(&format!("script-src 'nonce-{nonce}'")));
        let document = String::from_utf8(served.into_body()).unwrap();
        assert!(document.contains("&lt;h1&gt;Report&lt;/h1&gt;&lt;/div&gt;&lt;script&gt;"));
        assert!(!document.contains("<script>fetch"));

        for (uri, method) in [
            ("html-artifact://localhost/artifact-first", Method::POST),
            ("html-artifact://localhost/artifact-second", Method::GET),
            (
                "html-artifact://localhost/artifact-first?path=secret",
                Method::GET,
            ),
            (
                "html-artifact://localhost/artifact-first/../../secret",
                Method::GET,
            ),
            ("html-artifact://localhost/%61rtifact-first", Method::GET),
            ("html-artifact://other/artifact-first", Method::GET),
            ("html-artifact://user@localhost/artifact-first", Method::GET),
            (
                "https://html-artifact.localhost/artifact-first",
                Method::GET,
            ),
        ] {
            let denied = response(&previews, Some("project"), LABEL, &request(method, uri));
            assert_eq!(denied.status(), StatusCode::NOT_FOUND, "{uri}");
            assert!(denied.body().is_empty());
        }
        for (project, label) in [
            (None, LABEL),
            (Some("different"), LABEL),
            (Some("project"), "main"),
            (Some("project"), "artifact-second"),
        ] {
            assert_eq!(
                response(&previews, project, label, &exact).status(),
                StatusCode::NOT_FOUND
            );
        }
    }

    #[test]
    fn artifact_reads_reject_escape_attempts_and_oversized_files() {
        let project = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(project.path()).unwrap();
        let outside = tempfile::tempdir().unwrap();
        let external = outside.path().join("outside.html");
        fs::write(&external, b"private").unwrap();
        fs::write(root.join("report.HTML"), b"<p>report</p>").unwrap();
        assert_eq!(
            read_artifact(&root, Path::new("report.HTML")).unwrap(),
            b"<p>report</p>"
        );

        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join(".git/internal.html"), b"private").unwrap();
        fs::File::create(root.join("large.html"))
            .unwrap()
            .set_len(LIMIT + 1)
            .unwrap();
        fs::create_dir(root.join("directory.html")).unwrap();
        for path in [
            external.as_path(),
            Path::new("../report.HTML"),
            Path::new(".git/internal.html"),
            Path::new("file.txt"),
            Path::new("large.html"),
            Path::new("directory.html"),
        ] {
            assert!(read_artifact(&root, path).is_err(), "{}", path.display());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink(&external, root.join("link.html")).unwrap();
            symlink(outside.path(), root.join("linked-dir")).unwrap();
            assert!(read_artifact(&root, Path::new("link.html")).is_err());
            assert!(read_artifact(&root, Path::new("linked-dir/outside.html")).is_err());
        }
    }

    #[test]
    fn capabilities_grant_permissions_only_to_main() {
        let capabilities = Path::new(env!("CARGO_MANIFEST_DIR")).join("capabilities");
        let mut has_preview_capability = false;
        for entry in fs::read_dir(capabilities).unwrap() {
            let entry = entry.unwrap();
            let capability: serde_json::Value =
                serde_json::from_slice(&fs::read(entry.path()).unwrap()).unwrap();
            let permissions = capability["permissions"].as_array().unwrap();
            if capability["identifier"] == "artifact-preview" {
                has_preview_capability = true;
                assert!(permissions.is_empty());
                assert_eq!(capability["windows"], serde_json::json!(["artifact-*"]));
            }
            if !permissions.is_empty() {
                assert_eq!(capability["windows"], serde_json::json!(["main"]));
                assert!(capability.get("webviews").is_none());
            }
            assert!(capability.get("remote").is_none());
        }
        assert!(has_preview_capability);
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        assert!(config["app"]["security"].get("capabilities").is_none());
    }
}
