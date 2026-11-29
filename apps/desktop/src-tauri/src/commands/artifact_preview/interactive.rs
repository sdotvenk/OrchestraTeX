use super::{remove_preview, validate_artifact, Previews, ProjectState, LIMIT, SCHEME};
use crate::commands::fs::{open_project_file_parent, read_bounded_file_at};
use percent_encoding::percent_decode_str;
use std::{
    collections::HashMap,
    ffi::{c_char, c_void, CStr, CString, OsStr},
    path::Path,
    sync::{Arc, Mutex},
};
use tauri::{http::Uri, AppHandle, Manager};
use tokio::sync::oneshot;

const ENTRY: &str = "/index.html";
const MAX_SNAPSHOT_BYTES: usize = 12 * 1024 * 1024;
const MAX_ASSETS: usize = 128;
const MAX_DIRECTORY_ENTRIES: usize = 2048;
const CSP: &CStr = c"sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const RESOURCE_RULES: &CStr = c"[
    {\"trigger\":{\"url-filter\":\".*\"},\"action\":{\"type\":\"block\"}},
    {\"trigger\":{\"url-filter\":\"^html-artifact://\"},\"action\":{\"type\":\"ignore-previous-rules\"}},
    {\"trigger\":{\"url-filter\":\"^data:\"},\"action\":{\"type\":\"ignore-previous-rules\"}},
    {\"trigger\":{\"url-filter\":\"^blob:\"},\"action\":{\"type\":\"ignore-previous-rules\"}}
]";

struct Resource {
    mime: &'static CStr,
    bytes: Vec<u8>,
}

pub(super) struct Snapshot {
    entry: Resource,
    assets: HashMap<String, Resource>,
    bytes: usize,
}

impl Snapshot {
    pub(super) fn read(root: &Path, path: &Path) -> Result<Self, String> {
        validate_artifact(path)?;
        let (directory, name) = open_project_file_parent(root, path).map_err(|e| e.to_string())?;
        let entry = read_bounded_file_at(&directory, name, LIMIT).map_err(|e| e.to_string())?;
        let mut bytes = entry.len();
        let mut assets = HashMap::new();
        let entries = directory.entries().map_err(|e| e.to_string())?;
        for (index, candidate) in entries.enumerate() {
            if index == MAX_DIRECTORY_ENTRIES {
                return Err("Too many files beside the HTML artifact. Move it and its assets into their own folder.".into());
            }
            let candidate = candidate.map_err(|e| e.to_string())?.file_name();
            let Some(asset) = candidate.to_str().and_then(asset_name) else {
                continue;
            };
            let Some(mime) = asset_mime(asset) else {
                continue;
            };
            let Ok(payload) = read_bounded_file_at(&directory, &candidate, LIMIT) else {
                continue;
            };
            bytes += payload.len();
            if assets.len() == MAX_ASSETS || bytes > MAX_SNAPSHOT_BYTES {
                return Err("HTML preview assets exceed the snapshot limit. Move the artifact and its assets into their own folder.".into());
            }
            assets.insert(
                asset.to_owned(),
                Resource {
                    mime,
                    bytes: payload,
                },
            );
        }
        Ok(Self {
            entry: Resource {
                mime: c"text/html",
                bytes: entry,
            },
            assets,
            bytes,
        })
    }

    pub(super) fn len(&self) -> usize {
        self.bytes
    }

    fn resource(&self, label: &str, method: &str, url: &str) -> Option<&Resource> {
        let uri: Uri = url.parse().ok()?;
        if method != "GET"
            || uri.scheme_str() != Some(SCHEME)
            || uri.authority()?.as_str() != label
            || uri.query().is_some()
            || url.contains('#')
        {
            return None;
        }
        if uri.path() == ENTRY {
            return Some(&self.entry);
        }
        let name = percent_decode_str(uri.path().strip_prefix('/')?)
            .decode_utf8()
            .ok()?;
        self.assets.get(asset_name(&name)?)
    }
}

fn asset_name(name: &str) -> Option<&str> {
    (!name.is_empty()
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':'])
        && !name.chars().any(char::is_control))
    .then_some(name)
}

fn asset_mime(name: &str) -> Option<&'static CStr> {
    match Path::new(name)
        .extension()
        .and_then(OsStr::to_str)?
        .to_ascii_lowercase()
        .as_str()
    {
        "js" | "mjs" => Some(c"text/javascript"),
        "css" => Some(c"text/css"),
        "png" => Some(c"image/png"),
        "jpg" | "jpeg" => Some(c"image/jpeg"),
        "gif" => Some(c"image/gif"),
        "webp" => Some(c"image/webp"),
        "svg" => Some(c"image/svg+xml"),
        "avif" => Some(c"image/avif"),
        "ico" => Some(c"image/x-icon"),
        _ => None,
    }
}

fn entry_url(label: &str) -> String {
    format!("{SCHEME}://{label}{ENTRY}")
}

fn navigation_allowed(url: &str, entry: &str) -> bool {
    url.split('#').next() == Some(entry)
}

// Native callbacks run on the AppKit main thread. The WKWebView owns this
// context until its window closes or construction fails.
struct NativePreview {
    app: AppHandle,
    label: String,
    project: String,
    entry: String,
    snapshot: Arc<Snapshot>,
    ready: Option<oneshot::Sender<Result<(), String>>>,
}

impl NativePreview {
    fn is_active(&self) -> bool {
        let project = self.app.state::<Mutex<ProjectState>>();
        let previews = self.app.state::<Previews>();
        project.lock().is_ok_and(|state| {
            state.project_path.as_deref() == Some(self.project.as_str())
                && previews
                    .0
                    .lock()
                    .is_ok_and(|entries| entries.contains_key(&self.label))
        })
    }
}

#[repr(C)]
struct NativeResource {
    mime: *const c_char,
    csp: *const c_char,
    bytes: *const u8,
    len: usize,
}

extern "C" {
    fn ox_artifact_available() -> bool;
    fn ox_artifact_open(
        context: *mut c_void,
        label: *const c_char,
        entry: *const c_char,
        rules: *const c_char,
    );
    fn ox_artifact_close(label: *const c_char);
}

pub(super) async fn available(app: &AppHandle) -> bool {
    let (tx, rx) = oneshot::channel();
    if app
        .run_on_main_thread(move || {
            // The selector checks touch AppKit and WebKit classes on the main thread.
            let _ = tx.send(unsafe { ox_artifact_available() });
        })
        .is_err()
    {
        return false;
    }
    rx.await.unwrap_or(false)
}

pub(super) async fn open(
    app: &AppHandle,
    label: String,
    project: String,
    snapshot: Arc<Snapshot>,
) -> Result<(), String> {
    let (tx, rx) = oneshot::channel();
    let preview = Box::new(NativePreview {
        app: app.clone(),
        entry: entry_url(&label),
        label: label.clone(),
        project,
        snapshot,
        ready: Some(tx),
    });
    let scheduled = app.run_on_main_thread(move || {
        if !preview.is_active() {
            return;
        }
        let label = CString::new(preview.label.as_str()).expect("generated preview label");
        let entry = CString::new(preview.entry.as_str()).expect("generated preview URL");
        // Native code copies both strings before returning and takes ownership of
        // the context, including when it cannot open a window.
        unsafe {
            ox_artifact_open(
                Box::into_raw(preview).cast(),
                label.as_ptr(),
                entry.as_ptr(),
                RESOURCE_RULES.as_ptr(),
            )
        };
    });
    let result = match scheduled {
        Ok(()) => rx
            .await
            .unwrap_or_else(|_| Err("The HTML preview was closed before it opened.".into())),
        Err(error) => Err(error.to_string()),
    };
    if result.is_err() {
        remove_preview(app, &label);
    }
    result
}

pub(super) fn close(app: &AppHandle, label: String) {
    let _ = app.run_on_main_thread(move || {
        let label = CString::new(label).expect("generated preview label");
        // Native code uses the label only for the duration of the call.
        unsafe { ox_artifact_close(label.as_ptr()) };
    });
}

#[no_mangle]
unsafe extern "C" fn ox_artifact_rust_navigation(
    context: &NativePreview,
    url: *const c_char,
) -> bool {
    !url.is_null()
        && CStr::from_ptr(url)
            .to_str()
            .is_ok_and(|url| navigation_allowed(url, &context.entry))
        && context.is_active()
}

#[no_mangle]
unsafe extern "C" fn ox_artifact_rust_request(
    context: &NativePreview,
    method: *const c_char,
    url: *const c_char,
    response: &mut NativeResource,
) -> bool {
    if method.is_null() || url.is_null() {
        return false;
    }
    let (Ok(method), Ok(url)) = (
        CStr::from_ptr(method).to_str(),
        CStr::from_ptr(url).to_str(),
    ) else {
        return false;
    };
    let Some(resource) = context.snapshot.resource(&context.label, method, url) else {
        return false;
    };
    if !context.is_active() {
        return false;
    }
    // Native code copies the bytes synchronously while the context is alive.
    *response = NativeResource {
        mime: resource.mime.as_ptr(),
        csp: CSP.as_ptr(),
        bytes: resource.bytes.as_ptr(),
        len: resource.bytes.len(),
    };
    true
}

#[no_mangle]
extern "C" fn ox_artifact_rust_ready(context: &mut NativePreview, success: bool) {
    if let Some(ready) = context.ready.take() {
        let _ = ready.send(if success {
            Ok(())
        } else {
            Err(
                "Could not initialize the isolated HTML preview. Open a static preview instead."
                    .into(),
            )
        });
    }
}

#[no_mangle]
unsafe extern "C" fn ox_artifact_rust_drop(context: *mut NativePreview) {
    let context = Box::from_raw(context);
    remove_preview(&context.app, &context.label);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    const LABEL: &str = "artifact-first";

    #[test]
    fn navigation_stays_at_the_entry_document() {
        let entry = entry_url(LABEL);
        assert!(navigation_allowed(&entry, &entry));
        assert!(navigation_allowed(&format!("{entry}#section"), &entry));
        for url in [
            "https://example.invalid/index.html",
            "http://127.0.0.1:9999/",
            "file:///index.html",
            "data:text/html,content",
            "blob:null/0000",
            "javascript:alert(1)",
            "ipc://localhost/read_file",
            "tauri://localhost/index.html",
            "project-asset://localhost/index.html",
            "html-artifact://artifact-second/index.html",
            "html-artifact://artifact-first/index.html?x=1",
            "html-artifact://artifact-first/style.css",
        ] {
            assert!(!navigation_allowed(url, &entry), "{url}");
        }
    }

    #[test]
    fn scheme_serves_only_bounded_same_directory_files() {
        let project = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(project.path()).unwrap();
        fs::create_dir_all(root.join("preview/nested")).unwrap();
        fs::write(root.join("preview/report.html"), b"<h1>Report</h1>").unwrap();
        fs::write(root.join("preview/style dark.css"), b"h1 { color: red }").unwrap();
        fs::write(root.join("preview/controls.js"), b"let count = 0;").unwrap();
        fs::write(root.join("preview/other.html"), b"other document").unwrap();
        fs::write(root.join("preview/.secret.js"), b"hidden").unwrap();
        fs::write(root.join("preview/nested/internal.js"), b"nested").unwrap();
        fs::write(root.join("outside.js"), b"outside").unwrap();
        fs::File::create(root.join("preview/big.css"))
            .unwrap()
            .set_len(LIMIT + 1)
            .unwrap();
        symlink(root.join("outside.js"), root.join("preview/link.js")).unwrap();
        symlink(root.join("preview"), root.join("linked")).unwrap();
        symlink(
            root.join("preview/report.html"),
            root.join("preview/link.html"),
        )
        .unwrap();

        let snapshot = Snapshot::read(&root, Path::new("preview/report.html")).unwrap();
        fs::write(root.join("preview/style dark.css"), b"from a later edit").unwrap();
        let get =
            |path: &str| snapshot.resource(LABEL, "GET", &format!("{SCHEME}://{LABEL}{path}"));
        assert_eq!(get(ENTRY).unwrap().bytes, b"<h1>Report</h1>");
        assert_eq!(
            get("/style%20dark.css").unwrap().bytes,
            b"h1 { color: red }"
        );
        assert_eq!(get("/controls.js").unwrap().mime, c"text/javascript");
        for path in [
            "/other.html",
            "/.secret.js",
            "/%2esecret.js",
            "/nested/internal.js",
            "/nested%2finternal.js",
            "/nested%5cinternal.js",
            "/../outside.js",
            "/%2e%2e%2foutside.js",
            "/link.js",
            "/big.css",
            "/controls.js?foo",
            "/controls.js#fragment",
        ] {
            assert!(get(path).is_none(), "{path}");
        }
        for (method, url) in [
            ("POST", "html-artifact://artifact-first/controls.js"),
            ("HEAD", "html-artifact://artifact-first/controls.js"),
            ("GET", "html-artifact://artifact-first.evil/controls.js"),
            ("GET", "html-artifact://artifact-first:80/controls.js"),
            ("GET", "html-artifact://user@artifact-first/controls.js"),
            ("GET", "html-artifact://artifact-second/controls.js"),
            ("GET", "http://artifact-first/controls.js"),
            ("GET", "project-asset://artifact-first/controls.js"),
        ] {
            assert!(
                snapshot.resource(LABEL, method, url).is_none(),
                "{method} {url}"
            );
        }
        for path in ["linked/report.html", "preview/link.html", "../report.html"] {
            assert!(Snapshot::read(&root, Path::new(path)).is_err(), "{path}");
        }
    }

    #[test]
    fn interactive_snapshot_has_an_aggregate_byte_limit() {
        let project = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(project.path()).unwrap();
        fs::write(root.join("index.html"), b"artifact").unwrap();
        for name in ["one.js", "two.js", "three.js"] {
            fs::File::create(root.join(name))
                .unwrap()
                .set_len(LIMIT)
                .unwrap();
        }
        assert!(Snapshot::read(&root, Path::new("index.html")).is_err());
    }

    #[test]
    fn served_csp_has_only_the_required_resource_sources_and_sandbox_permissions() {
        let directives: HashMap<_, _> = CSP
            .to_str()
            .unwrap()
            .split("; ")
            .map(|directive| directive.split_once(' ').unwrap())
            .collect();
        assert_eq!(directives.len(), 11);
        for (directive, sources) in [
            ("sandbox", "allow-scripts"),
            ("default-src", "'none'"),
            ("script-src", "'self' 'unsafe-inline'"),
            ("style-src", "'self' 'unsafe-inline'"),
            ("img-src", "'self' data: blob:"),
            ("connect-src", "'none'"),
            ("frame-src", "'none'"),
            ("worker-src", "'none'"),
            ("form-action", "'none'"),
            ("base-uri", "'none'"),
            ("frame-ancestors", "'none'"),
        ] {
            assert_eq!(directives.get(directive), Some(&sources));
        }
    }
}
