//! Supervisor for `orchestratex-tex`, the checkpointing XeTeX live preview helper.
//!
//! One helper process typesets the open XeLaTeX document and keeps a snapshot after
//! every page. Editor buffers are sent as they change; the helper rolls back to the
//! page before the edit and streams the XDV pages that follow. This module owns the
//! process, rebuilds the XDV stream from its events, restarts it when an edit falls
//! before its first snapshot or it dies, and replays unsaved buffers after a restart.
//!
//! The helper lives in `engine/` and is found next to the app executable, through
//! `ORCHESTRATEX_TEX`, or on the TeX PATH. Its XeLaTeX format is built once per
//! helper and TeX installation and cached in the app cache directory.

use crate::commands::{fs, util};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::{hash_map::DefaultHasher, BTreeMap};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::Mutex;

const EVENT: &str = "latex-live-engine";
const MAX_RESTARTS: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(60);
const MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;
const FORMAT_TIMEOUT: Duration = Duration::from_secs(300);

/// Events from the helper; see `engine/README.md`.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum HelperEvent {
    Ready {},
    Page {
        generation: u64,
        page: i32,
        offset: usize,
        data: String,
        ms: f64,
    },
    Rollback {
        generation: u64,
        page: i32,
        length: usize,
    },
    Done {
        generation: u64,
        pages: i32,
        ms: f64,
    },
    Restart {
        reason: String,
    },
    Error {
        message: String,
    },
}

/// What the frontend sees.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum LiveEngineEvent {
    Preparing,
    Ready,
    Page {
        generation: u64,
        page: i32,
        ms: f64,
    },
    Rollback {
        generation: u64,
        page: i32,
    },
    Done {
        generation: u64,
        pages: i32,
        ms: f64,
    },
    Restarting {
        reason: String,
    },
    Stopped {
        reason: Option<String>,
    },
}

/// The XDV stream rebuilt from page and rollback events.
#[derive(Default)]
pub struct XdvStream {
    bytes: Vec<u8>,
    generation: u64,
    pages: i32,
}

impl XdvStream {
    fn apply(&mut self, event: &HelperEvent) -> Result<(), String> {
        match event {
            HelperEvent::Page {
                generation,
                page,
                offset,
                data,
                ..
            } => {
                if *offset != self.bytes.len() {
                    return Err(format!(
                        "page data at {offset} does not follow the stream at {}",
                        self.bytes.len()
                    ));
                }
                let data = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|e| e.to_string())?;
                self.bytes.extend_from_slice(&data);
                self.generation = *generation;
                self.pages = *page;
            }
            HelperEvent::Rollback {
                generation,
                page,
                length,
            } => {
                if *length > self.bytes.len() {
                    return Err("rollback past the end of the stream".into());
                }
                self.bytes.truncate(*length);
                self.generation = *generation;
                self.pages = *page;
            }
            _ => {}
        }
        Ok(())
    }

    fn reset(&mut self) {
        self.bytes.clear();
        self.pages = 0;
    }
}

struct Session {
    root: PathBuf,
    main_file: String,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    /// Unsaved buffers, replayed after a restart.
    buffers: BTreeMap<String, String>,
    restarts: Vec<Instant>,
    epoch: u64,
}

#[derive(Default)]
pub struct LiveEngine {
    session: Mutex<Option<Session>>,
    stream: Arc<std::sync::Mutex<XdvStream>>,
    epoch: std::sync::atomic::AtomicU64,
}

impl LiveEngine {
    pub async fn shutdown(&self) {
        if let Some(session) = self.session.lock().await.take() {
            stop_child(&session).await;
        }
    }
}

async fn stop_child(session: &Session) {
    let mut stdin = session.stdin.lock().await;
    let _ = stdin.write_all(b"{\"type\":\"shutdown\"}\n").await;
    let _ = stdin.flush().await;
    drop(stdin);
    let mut child = session.child.lock().await;
    if tokio::time::timeout(Duration::from_secs(2), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
}

fn executable_name() -> &'static str {
    if cfg!(windows) {
        "orchestratex-tex.exe"
    } else {
        "orchestratex-tex"
    }
}

/// Locate the helper: an explicit override, the app's own directory, then PATH.
pub fn find_helper(env_path: &str) -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ORCHESTRATEX_TEX").map(PathBuf::from) {
        return path.is_file().then_some(path);
    }
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(executable_name())));
    if let Some(path) = beside.filter(|path| path.is_file()) {
        return Some(path);
    }
    std::env::split_paths(env_path)
        .map(|dir| dir.join(executable_name()))
        .find(|path| path.is_file())
}

/// Cache key for the format: the helper build and the TeX installation it reads.
fn format_key(helper: &Path, env_path: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    helper.hash(&mut hasher);
    std::fs::metadata(helper)
        .and_then(|m| m.modified())
        .ok()
        .hash(&mut hasher);
    let kpsewhich = std::env::split_paths(env_path)
        .map(|dir| {
            dir.join(if cfg!(windows) {
                "kpsewhich.exe"
            } else {
                "kpsewhich"
            })
        })
        .find(|path| path.is_file());
    kpsewhich.hash(&mut hasher);
    if let Some(latex) = kpsewhich.as_ref().and_then(|k| {
        k.parent()
            .map(|dir| dir.join("../../texmf-dist/tex/latex/base/latex.ltx"))
    }) {
        std::fs::metadata(latex)
            .and_then(|m| m.modified())
            .ok()
            .hash(&mut hasher);
    }
    hasher.finish()
}

async fn ensure_format(app: &AppHandle, helper: &Path, env_path: &str) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("live-engine");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    let format = dir.join(format!("xelatex-{:016x}.fmt", format_key(helper, env_path)));
    if tokio::fs::try_exists(&format).await.unwrap_or(false) {
        return Ok(format);
    }
    let _ = app.emit(EVENT, LiveEngineEvent::Preparing);
    let helper = helper.to_str().ok_or("Helper path must be valid Unicode")?;
    let output = tokio::time::timeout(
        FORMAT_TIMEOUT,
        util::command(helper)
            .args(["--make-format", "--format"])
            .arg(&format)
            .env("PATH", env_path)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "Building the live preview format timed out".to_string())?
    .map_err(|e| format!("Could not run the live preview helper: {e}"))?;
    if !output.status.success() || !tokio::fs::try_exists(&format).await.unwrap_or(false) {
        let detail = String::from_utf8_lossy(&output.stdout);
        return Err(format!(
            "Building the live preview format failed: {}",
            detail.trim()
        ));
    }
    Ok(format)
}

fn edit_line(path: &str, text: &str) -> Result<Vec<u8>, String> {
    let mut line = serde_json::to_vec(&serde_json::json!({
        "type": "edit",
        "path": path,
        "text": text,
    }))
    .map_err(|e| e.to_string())?;
    line.push(b'\n');
    Ok(line)
}

/// Validate a project-relative source path the frontend wants to send.
fn relative_source(root: &Path, path: &str) -> Result<String, String> {
    let candidate = Path::new(path);
    if candidate.is_absolute()
        || candidate
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err("Live preview sources must be project-relative paths".into());
    }
    let joined = root.join(candidate);
    if joined.exists() {
        fs::canonical_path_in_project(&joined, root)?;
    }
    Ok(path.replace('\\', "/"))
}

async fn spawn(
    app: &AppHandle,
    engine: &LiveEngine,
    root: &Path,
    main_file: &str,
    buffers: BTreeMap<String, String>,
    restarts: Vec<Instant>,
) -> Result<Session, String> {
    let env_path = super::build_tex_env_path();
    let helper = find_helper(&env_path).ok_or("The live preview helper is not installed")?;
    let format = ensure_format(app, &helper, &env_path).await?;
    let mut command = util::command(helper.to_str().ok_or("Helper path must be valid Unicode")?);
    command
        .arg("--root")
        .arg(root)
        .arg("--main")
        .arg(main_file)
        .arg("--format")
        .arg(&format)
        .current_dir(root)
        .env("PATH", &env_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|e| format!("Could not start the live preview helper: {e}"))?;
    let stdout = child.stdout.take().ok_or("Missing helper stdout")?;
    let mut stdin = child.stdin.take().ok_or("Missing helper stdin")?;
    // Unsaved buffers go in before the first pass reads them.
    for (path, text) in &buffers {
        stdin
            .write_all(&edit_line(path, text)?)
            .await
            .map_err(|e| e.to_string())?;
    }
    let epoch = engine
        .epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    engine.stream.lock().unwrap().reset();
    let stream = engine.stream.clone();
    let reader_app = app.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut exit_reason = None;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(event) = serde_json::from_str::<HelperEvent>(&line) else {
                continue;
            };
            if let Err(error) = stream.lock().unwrap().apply(&event) {
                exit_reason = Some(error);
                break;
            }
            let forwarded = match event {
                HelperEvent::Ready {} => LiveEngineEvent::Ready,
                HelperEvent::Page {
                    generation,
                    page,
                    ms,
                    ..
                } => LiveEngineEvent::Page {
                    generation,
                    page,
                    ms,
                },
                HelperEvent::Rollback {
                    generation, page, ..
                } => LiveEngineEvent::Rollback { generation, page },
                HelperEvent::Done {
                    generation,
                    pages,
                    ms,
                } => LiveEngineEvent::Done {
                    generation,
                    pages,
                    ms,
                },
                HelperEvent::Restart { reason } => {
                    exit_reason = Some(reason);
                    break;
                }
                HelperEvent::Error { message } => {
                    exit_reason = Some(message);
                    continue;
                }
            };
            let _ = reader_app.emit(EVENT, forwarded);
        }
        restart_after_exit(reader_app, epoch, exit_reason).await;
    });
    Ok(Session {
        root: root.to_path_buf(),
        main_file: main_file.to_string(),
        stdin: Arc::new(Mutex::new(stdin)),
        child: Arc::new(Mutex::new(child)),
        buffers,
        restarts,
        epoch,
    })
}

/// The helper exited or asked for a fresh start: restart it with the latest
/// buffers, unless the session was stopped or replaced, or it keeps failing.
fn restart_after_exit(
    app: AppHandle,
    epoch: u64,
    reason: Option<String>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> {
    // Boxed because it starts a new helper, whose reader task calls back here.
    Box::pin(async move {
        let engine = app.state::<LiveEngine>();
        let mut guard = engine.session.lock().await;
        let Some(session) = guard.as_mut().filter(|s| s.epoch == epoch) else {
            return;
        };
        let now = Instant::now();
        session
            .restarts
            .retain(|t| now.duration_since(*t) < RESTART_WINDOW);
        if session.restarts.len() >= MAX_RESTARTS {
            let old = guard.take();
            if let Some(old) = old {
                stop_child(&old).await;
            }
            let _ = app.emit(
                EVENT,
                LiveEngineEvent::Stopped {
                    reason: Some(
                        reason.unwrap_or_else(|| "The live preview helper keeps exiting".into()),
                    ),
                },
            );
            return;
        }
        let reason = reason.unwrap_or_else(|| "The live preview helper exited".into());
        let _ = app.emit(EVENT, LiveEngineEvent::Restarting { reason });
        let old = guard.take().expect("checked above");
        stop_child(&old).await;
        let mut restarts = old.restarts.clone();
        restarts.push(now);
        match spawn(
            &app,
            &engine,
            &old.root,
            &old.main_file,
            old.buffers.clone(),
            restarts,
        )
        .await
        {
            Ok(session) => *guard = Some(session),
            Err(reason) => {
                let _ = app.emit(
                    EVENT,
                    LiveEngineEvent::Stopped {
                        reason: Some(reason),
                    },
                );
            }
        }
    })
}

fn open_project(app: &AppHandle) -> Result<PathBuf, String> {
    let state = app.state::<std::sync::Mutex<fs::ProjectState>>();
    let root = fs::open_project_path(&state)?;
    dunce::canonicalize(root).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn latex_live_engine_available() -> bool {
    find_helper(&super::build_tex_env_path()).is_some()
}

/// Start (or keep) a live session for `main_file` in the open project.
#[tauri::command]
pub async fn latex_live_engine_start(
    app: AppHandle,
    engine: State<'_, LiveEngine>,
    main_file: String,
) -> Result<(), String> {
    super::validate_relative_main_file(&main_file)?;
    let root = open_project(&app)?;
    let main = fs::canonical_path_in_project(&root.join(&main_file), &root)?;
    let main_file = main
        .strip_prefix(&root)
        .map_err(|e| e.to_string())?
        .to_string_lossy()
        .replace('\\', "/");
    let mut guard = engine.session.lock().await;
    if guard
        .as_ref()
        .is_some_and(|s| s.root == root && s.main_file == main_file)
    {
        return Ok(());
    }
    if let Some(old) = guard.take() {
        stop_child(&old).await;
    }
    *guard = Some(
        spawn(
            &app,
            &engine,
            &root,
            &main_file,
            BTreeMap::new(),
            Vec::new(),
        )
        .await?,
    );
    Ok(())
}

/// Send the current text of one source file.
#[tauri::command]
pub async fn latex_live_engine_edit(
    engine: State<'_, LiveEngine>,
    path: String,
    text: String,
) -> Result<(), String> {
    if text.len() > MAX_BUFFER_BYTES {
        return Err("This file is too large for live preview".into());
    }
    let mut guard = engine.session.lock().await;
    let session = guard.as_mut().ok_or("Live preview is not running")?;
    let path = relative_source(&session.root, &path)?;
    let line = edit_line(&path, &text)?;
    session.buffers.insert(path, text);
    let mut stdin = session.stdin.lock().await;
    stdin.write_all(&line).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn latex_live_engine_stop(
    app: AppHandle,
    engine: State<'_, LiveEngine>,
) -> Result<(), String> {
    engine.shutdown().await;
    let _ = app.emit(EVENT, LiveEngineEvent::Stopped { reason: None });
    Ok(())
}

/// The XDV stream of the pages typeset so far, for the preview renderer.
#[tauri::command]
pub fn latex_live_engine_xdv(engine: State<'_, LiveEngine>) -> tauri::ipc::Response {
    tauri::ipc::Response::new(engine.stream.lock().unwrap().bytes.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(offset: usize, bytes: &[u8], page: i32) -> HelperEvent {
        HelperEvent::Page {
            generation: 0,
            page,
            offset,
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
            ms: 1.0,
        }
    }

    #[test]
    fn rebuilds_the_stream_across_rollbacks() {
        let mut stream = XdvStream::default();
        stream.apply(&page(0, b"pre-p1", 1)).unwrap();
        stream.apply(&page(6, b"-p2", 2)).unwrap();
        stream.apply(&page(9, b"-p3", 3)).unwrap();
        assert_eq!(stream.bytes, b"pre-p1-p2-p3");
        stream
            .apply(&HelperEvent::Rollback {
                generation: 1,
                page: 1,
                length: 6,
            })
            .unwrap();
        assert_eq!((stream.bytes.as_slice(), stream.pages), (&b"pre-p1"[..], 1));
        stream.apply(&page(6, b"-P2", 2)).unwrap();
        assert_eq!(stream.bytes, b"pre-p1-P2");
        assert!(stream.apply(&page(3, b"gap", 3)).is_err());
        assert!(stream
            .apply(&HelperEvent::Rollback {
                generation: 2,
                page: 9,
                length: 99
            })
            .is_err());
    }

    #[test]
    fn parses_helper_events() {
        let event: HelperEvent =
            serde_json::from_str(r#"{"type":"done","generation":3,"pages":64,"ms":12.5}"#).unwrap();
        assert!(matches!(
            event,
            HelperEvent::Done {
                generation: 3,
                pages: 64,
                ..
            }
        ));
        let event: HelperEvent =
            serde_json::from_str(r#"{"type":"restart","reason":"preamble"}"#).unwrap();
        assert!(matches!(event, HelperEvent::Restart { .. }));
    }

    #[test]
    fn only_accepts_plain_relative_sources() {
        let root = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(root.path()).unwrap();
        assert_eq!(
            relative_source(&root, "sections/a.tex").unwrap(),
            "sections/a.tex"
        );
        for bad in ["../x.tex", "/etc/passwd", "a/../../b.tex", "./a.tex"] {
            assert!(relative_source(&root, bad).is_err(), "{bad}");
        }
        let line = edit_line("a.tex", "x \"y\"\n").unwrap();
        assert!(line.ends_with(b"\n"));
        let parsed: serde_json::Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(parsed["text"], "x \"y\"\n");
    }
}
