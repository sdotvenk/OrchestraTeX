//! Supervisor for `orchestratex-tex`, the checkpointing XeTeX live preview helper.
//!
//! One helper process typesets the open XeLaTeX document and keeps a snapshot after
//! every page. Editor buffers are sent as they change; the helper rolls back to the
//! page before the edit and streams the XDV pages that follow. This module owns the
//! process, rebuilds the XDV stream from its events, restarts it when an edit falls
//! before its first snapshot or it dies, and replays unsaved buffers after a restart.
//!
//! The helper lives in `engine/` and is found through `ORCHESTRATEX_TEX`, next to
//! the app executable (where `scripts/build-live-engine.mjs` and
//! the `live-engine.conf.json` it writes bundle it), in `engine/target/release` for
//! development builds, or on the TeX PATH. Its XDV pages become preview PDFs through
//! the MIT-licensed converter in `engine/xdv`. Its XeLaTeX format is built once per
//! helper and TeX file source and cached in the app cache directory. Without an
//! installed TeX distribution, TeX files come from Tectonic's bundle, downloaded
//! on demand into the app cache (see `engine/texfiles`).

use crate::commands::{fs, util};
use base64::Engine as _;
use orchestratex_texfiles::{Choice, Kind, Options, TexFiles};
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
        #[serde(default)]
        revision: u64,
    },
    Rollback {
        generation: u64,
        page: i32,
        length: usize,
        #[serde(default)]
        revision: u64,
        #[serde(default)]
        sync_length: usize,
    },
    /// SyncTeX lines for the pages that follow, appended at `offset`.
    Sync {
        offset: usize,
        data: String,
    },
    Done {
        generation: u64,
        pages: i32,
        ms: f64,
        #[serde(default)]
        revision: u64,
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
    /// A new preview PDF; fetch it with `latex_live_engine_pdf`.
    #[serde(rename_all = "camelCase")]
    Pdf {
        seq: u64,
        revision: u64,
        pages: usize,
        fresh_pages: usize,
        complete: bool,
        ms: f64,
    },
}

/// The XDV stream rebuilt from page and rollback events.
#[derive(Default)]
pub struct XdvStream {
    bytes: Vec<u8>,
    /// The run's SyncTeX output, kept in step with `bytes` for clicks on the preview.
    sync: Vec<u8>,
    generation: u64,
    pages: i32,
    revision: u64,
    complete: bool,
    /// Set by a rollback: the next page is the one the user just edited.
    awaiting_edit: bool,
}

/// What a helper event means for the preview PDF.
#[derive(Debug, PartialEq)]
enum Render {
    None,
    /// New pages; render soon, but no more often than the throttle allows.
    Soon,
    /// The edited page or the end of the document; render now.
    Now,
}

impl XdvStream {
    fn apply(&mut self, event: &HelperEvent) -> Result<Render, String> {
        match event {
            HelperEvent::Page {
                generation,
                page,
                offset,
                data,
                revision,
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
                self.revision = *revision;
                self.complete = false;
                if std::mem::take(&mut self.awaiting_edit) {
                    return Ok(Render::Now);
                }
                return Ok(Render::Soon);
            }
            HelperEvent::Sync { offset, data } => {
                if *offset != self.sync.len() {
                    return Err(format!(
                        "SyncTeX data at {offset} does not follow the stream at {}",
                        self.sync.len()
                    ));
                }
                let data = base64::engine::general_purpose::STANDARD
                    .decode(data)
                    .map_err(|e| e.to_string())?;
                self.sync.extend_from_slice(&data);
            }
            HelperEvent::Rollback {
                generation,
                page,
                length,
                revision,
                sync_length,
            } => {
                if *length > self.bytes.len() {
                    return Err("rollback past the end of the stream".into());
                }
                self.bytes.truncate(*length);
                self.sync.truncate(*sync_length);
                self.generation = *generation;
                self.pages = *page;
                self.revision = *revision;
                self.complete = false;
                self.awaiting_edit = true;
            }
            HelperEvent::Done { revision, .. } => {
                self.revision = *revision;
                self.complete = true;
                return Ok(Render::Now);
            }
            _ => {}
        }
        Ok(Render::None)
    }

    fn reset(&mut self) {
        self.bytes.clear();
        self.sync.clear();
        self.pages = 0;
        self.complete = false;
        self.awaiting_edit = false;
    }
}

struct Session {
    root: PathBuf,
    main_file: String,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    /// Unsaved buffers and their revisions, replayed after a restart.
    buffers: BTreeMap<String, (String, u64)>,
    restarts: Vec<Instant>,
    epoch: u64,
}

#[derive(Default)]
pub struct LiveEngine {
    session: Mutex<Option<Session>>,
    stream: Arc<std::sync::Mutex<XdvStream>>,
    epoch: std::sync::atomic::AtomicU64,
    preview: Arc<Previewer>,
    /// TeX support files, opened once per TeX `PATH`.
    tex: Mutex<Option<(String, Arc<TexFiles>)>>,
    /// The parsed SyncTeX map, reused while comment markers look up many
    /// source lines at once.
    sync_map: std::sync::Mutex<Option<CachedSyncMap>>,
}

/// A parsed SyncTeX map and the hash of the data it came from.
type CachedSyncMap = (u64, Arc<super::synctex::SyncMap>);

/// The TeX files the helper and the converter read: an installed distribution
/// when there is one, otherwise Tectonic's bundle, downloaded on demand into the
/// app cache so nothing has to be installed.
async fn tex_files(
    app: &AppHandle,
    engine: &LiveEngine,
    env_path: &str,
) -> Result<Arc<TexFiles>, String> {
    let mut guard = engine.tex.lock().await;
    if let Some((path, files)) = guard.as_ref() {
        if path == env_path {
            return Ok(files.clone());
        }
    }
    // Opening the bundle the first time downloads its index.
    let _ = app.emit(EVENT, LiveEngineEvent::Preparing);
    let options = Options {
        choice: Choice::Auto,
        path_env: Some(env_path.to_string()),
        bundle: std::env::var(orchestratex_texfiles::ENV_BUNDLE)
            .ok()
            .filter(|v| !v.is_empty()),
        cache_dir: Some(bundle_cache_dir(app)?),
    };
    let files = tauri::async_runtime::spawn_blocking(move || TexFiles::open(&options))
        .await
        .map_err(|e| e.to_string())??;
    let files = Arc::new(files);
    *guard = Some((env_path.to_string(), files.clone()));
    Ok(files)
}

fn bundle_cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("tex-bundle"))
}

/// Environment telling the helper to read the same TeX files as `files`.
fn tex_env(app: &AppHandle, files: &TexFiles) -> Result<Vec<(&'static str, String)>, String> {
    let mut env = vec![(
        orchestratex_texfiles::ENV_SOURCE,
        if files.is_bundle() {
            "bundle"
        } else {
            "installed"
        }
        .to_string(),
    )];
    if files.is_bundle() {
        env.push((
            orchestratex_texfiles::ENV_CACHE,
            bundle_cache_dir(app)?.to_string_lossy().into_owned(),
        ));
        if let Ok(bundle) = std::env::var(orchestratex_texfiles::ENV_BUNDLE) {
            env.push((orchestratex_texfiles::ENV_BUNDLE, bundle));
        }
    }
    Ok(env)
}

/// Converter file lookups: pictures in the project first, then the TeX files.
struct TexResolver {
    root: PathBuf,
    files: Arc<TexFiles>,
}

impl orchestratex_xdv::Resolver for TexResolver {
    fn read(
        &self,
        name: &str,
        kind: orchestratex_xdv::FileKind,
    ) -> Option<(PathBuf, Arc<Vec<u8>>)> {
        use orchestratex_xdv::FileKind;
        if kind == FileKind::Picture && !Path::new(name).is_absolute() {
            let local = self.root.join(name);
            if let Ok(bytes) = std::fs::read(&local) {
                return Some((local, Arc::new(bytes)));
            }
        }
        let kind = match kind {
            FileKind::Tfm => Kind::Tfm,
            FileKind::Type1 => Kind::Type1,
            FileKind::Encoding => Kind::Encoding,
            FileKind::Map => Kind::Map,
            FileKind::OpenType => Kind::OpenType,
            FileKind::Picture => Kind::Other,
        };
        self.files.read(name, kind)
    }
}

const PREVIEW_INTERVAL: Duration = Duration::from_millis(120);

/// Turns the XDV stream into preview PDFs with the MIT-licensed converter in
/// `engine/xdv`, on a background task.
#[derive(Default)]
struct Previewer {
    wake: tokio::sync::Notify,
    started: std::sync::atomic::AtomicBool,
    /// `Some(urgent)` while a render is wanted.
    pending: std::sync::Mutex<Option<bool>>,
    converter: Arc<std::sync::Mutex<Option<orchestratex_xdv::Converter>>>,
    latest: std::sync::Mutex<Option<(u64, Arc<Vec<u8>>)>>,
}

impl Previewer {
    fn request(&self, urgent: bool) {
        let mut pending = self.pending.lock().unwrap();
        *pending = Some(pending.unwrap_or(false) || urgent);
        drop(pending);
        self.wake.notify_one();
    }

    fn reset(&self, root: &Path, files: Arc<TexFiles>) {
        let resolver = TexResolver {
            root: root.to_path_buf(),
            files,
        };
        *self.converter.lock().unwrap() =
            Some(orchestratex_xdv::Converter::new(Box::new(resolver)));
        *self.latest.lock().unwrap() = None;
        *self.pending.lock().unwrap() = None;
    }

    fn start(self: &Arc<Self>, app: AppHandle, stream: Arc<std::sync::Mutex<XdvStream>>) {
        if self.started.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let preview = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut last = Instant::now() - PREVIEW_INTERVAL;
            let mut seq = 0u64;
            loop {
                preview.wake.notified().await;
                let Some(urgent) = *preview.pending.lock().unwrap() else {
                    continue;
                };
                if !urgent {
                    tokio::time::sleep_until((last + PREVIEW_INTERVAL).into()).await;
                }
                if preview.pending.lock().unwrap().take().is_none() {
                    continue;
                }
                last = Instant::now();
                let (bytes, complete, revision) = {
                    let stream = stream.lock().unwrap();
                    (stream.bytes.clone(), stream.complete, stream.revision)
                };
                let converter = preview.converter.clone();
                let started = Instant::now();
                let converted = tokio::task::spawn_blocking(move || {
                    converter
                        .lock()
                        .unwrap()
                        .as_mut()
                        .map(|c| (c.convert(&bytes, complete), c.take_warnings()))
                })
                .await;
                let Ok(Some((result, warnings))) = converted else {
                    continue;
                };
                for warning in warnings {
                    eprintln!("[live preview] {warning}");
                }
                match result {
                    Ok(output) => {
                        seq += 1;
                        *preview.latest.lock().unwrap() = Some((seq, Arc::new(output.pdf)));
                        let _ = app.emit(
                            EVENT,
                            LiveEngineEvent::Pdf {
                                seq,
                                revision,
                                pages: output.pages,
                                fresh_pages: output.fresh_pages,
                                complete,
                                ms: started.elapsed().as_secs_f64() * 1000.0,
                            },
                        );
                    }
                    Err(error) => eprintln!("[live preview] {error}"),
                }
            }
        });
    }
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
    // Development builds use the helper built in the repository's engine/.
    #[cfg(debug_assertions)]
    {
        let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../engine/target/release")
            .join(executable_name());
        if dev.is_file() {
            return Some(dev);
        }
    }
    std::env::split_paths(env_path)
        .map(|dir| dir.join(executable_name()))
        .find(|path| path.is_file())
}

/// Cache key for the format: the helper build and the TeX files it reads.
fn format_key(helper: &Path, files: &TexFiles) -> u64 {
    let mut hasher = DefaultHasher::new();
    helper.hash(&mut hasher);
    std::fs::metadata(helper)
        .and_then(|m| m.modified())
        .ok()
        .hash(&mut hasher);
    files.identity().hash(&mut hasher);
    hasher.finish()
}

async fn ensure_format(
    app: &AppHandle,
    helper: &Path,
    env_path: &str,
    files: &TexFiles,
) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("live-engine");
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| e.to_string())?;
    let format = dir.join(format!("xelatex-{:016x}.fmt", format_key(helper, files)));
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
            .envs(tex_env(app, files)?)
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

fn edit_line(path: &str, text: &str, revision: u64) -> Result<Vec<u8>, String> {
    let mut line = serde_json::to_vec(&serde_json::json!({
        "type": "edit",
        "path": path,
        "text": text,
        "revision": revision,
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
    buffers: BTreeMap<String, (String, u64)>,
    restarts: Vec<Instant>,
) -> Result<Session, String> {
    let env_path = super::build_tex_env_path();
    let helper = find_helper(&env_path).ok_or("The live preview helper is not installed")?;
    let files = tex_files(app, engine, &env_path).await?;
    let format = ensure_format(app, &helper, &env_path, &files).await?;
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
        .envs(tex_env(app, &files)?)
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
    for (path, (text, revision)) in &buffers {
        stdin
            .write_all(&edit_line(path, text, *revision)?)
            .await
            .map_err(|e| e.to_string())?;
    }
    let epoch = engine
        .epoch
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        + 1;
    engine.stream.lock().unwrap().reset();
    let stream = engine.stream.clone();
    let preview = engine.preview.clone();
    let reader_app = app.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut exit_reason = None;
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(event) = serde_json::from_str::<HelperEvent>(&line) else {
                continue;
            };
            let render = stream.lock().unwrap().apply(&event);
            match render {
                Ok(Render::Now) => preview.request(true),
                Ok(Render::Soon) => preview.request(false),
                Ok(Render::None) => {}
                Err(error) => {
                    exit_reason = Some(error);
                    break;
                }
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
                    ..
                } => LiveEngineEvent::Done {
                    generation,
                    pages,
                    ms,
                },
                // Kept in the stream for clicks on the preview; nothing to show.
                HelperEvent::Sync { .. } => continue,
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
    let files = tex_files(&app, &engine, &super::build_tex_env_path()).await?;
    engine.preview.reset(&root, files);
    engine.preview.start(app.clone(), engine.stream.clone());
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
    revision: u64,
) -> Result<(), String> {
    if text.len() > MAX_BUFFER_BYTES {
        return Err("This file is too large for live preview".into());
    }
    let mut guard = engine.session.lock().await;
    let session = guard.as_mut().ok_or("Live preview is not running")?;
    let path = relative_source(&session.root, &path)?;
    let line = edit_line(&path, &text, revision)?;
    session.buffers.insert(path, (text, revision));
    let mut stdin = session.stdin.lock().await;
    stdin.write_all(&line).await.map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())
}

/// Re-read project files changed outside the editor (agent edits, git, other
/// apps). Files with unsaved editor buffers keep the buffer.
#[tauri::command]
pub async fn latex_live_engine_refresh(
    engine: State<'_, LiveEngine>,
    revision: u64,
) -> Result<(), String> {
    let mut guard = engine.session.lock().await;
    let session = guard.as_mut().ok_or("Live preview is not running")?;
    let mut skip = Vec::new();
    let mut saved = Vec::new();
    for (path, (text, _)) in &session.buffers {
        match tokio::fs::read_to_string(session.root.join(path)).await {
            Ok(disk) if disk == *text => saved.push(path.clone()),
            _ => skip.push(path.clone()),
        }
    }
    // Saved buffers no longer need replaying after a restart.
    for path in saved {
        session.buffers.remove(&path);
    }
    let mut line = serde_json::to_vec(&serde_json::json!({
        "type": "refresh",
        "revision": revision,
        "skip": skip,
    }))
    .map_err(|e| e.to_string())?;
    line.push(b'\n');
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

/// The project root and the SyncTeX map for the live preview's current pages.
async fn live_sync_map(
    engine: &LiveEngine,
) -> Result<(PathBuf, Arc<super::synctex::SyncMap>), String> {
    let root = engine
        .session
        .lock()
        .await
        .as_ref()
        .map(|session| session.root.clone())
        .ok_or("The live engine is not running")?;
    let sync = engine.stream.lock().unwrap().sync.clone();
    if sync.is_empty() {
        return Err("No SyncTeX data yet".into());
    }
    let key = {
        let mut hasher = DefaultHasher::new();
        sync.hash(&mut hasher);
        hasher.finish()
    };
    if let Some((cached, map)) = engine.sync_map.lock().unwrap().as_ref() {
        if *cached == key {
            return Ok((root, map.clone()));
        }
    }
    let directory = root.clone();
    let map = tokio::task::spawn_blocking(move || {
        super::synctex::SyncMap::from_text(&String::from_utf8_lossy(&sync), &directory)
    })
    .await
    .map_err(|error| format!("Could not read SyncTeX data: {error}"))??;
    let map = Arc::new(map);
    *engine.sync_map.lock().unwrap() = Some((key, map.clone()));
    Ok((root, map))
}

/// The source position under a click on the live preview, from the SyncTeX
/// data the helper streams alongside the pages.
#[tauri::command]
pub async fn latex_live_engine_synctex_edit(
    engine: State<'_, LiveEngine>,
    page: u32,
    x: f64,
    y: f64,
) -> Result<super::SynctexResult, String> {
    let (root, map) = live_sync_map(&engine).await?;
    let result = map.edit(page, x, y)?;
    super::validated_synctex_source(result, &root, &root.to_string_lossy())
}

/// Where a source line appears in the live preview, for comment markers and
/// jumping from the editor to the PDF.
#[tauri::command]
pub async fn latex_live_engine_synctex_view(
    engine: State<'_, LiveEngine>,
    tex_path: String,
    line: u32,
    column: u32,
) -> Result<super::SynctexViewResult, String> {
    let (root, map) = live_sync_map(&engine).await?;
    let source =
        crate::commands::fs::canonical_project_path(Path::new(&tex_path), &root.to_string_lossy())?;
    map.view(&source, line.max(1), column.max(1))
}

/// The latest preview PDF.
#[tauri::command]
pub fn latex_live_engine_pdf(
    engine: State<'_, LiveEngine>,
) -> Result<tauri::ipc::Response, String> {
    let latest = engine.preview.latest.lock().unwrap().clone();
    let (_, pdf) = latest.ok_or("No live preview yet")?;
    Ok(tauri::ipc::Response::new(pdf.to_vec()))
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
            revision: 0,
        }
    }

    #[test]
    fn rebuilds_the_stream_across_rollbacks() {
        let mut stream = XdvStream::default();
        assert_eq!(stream.apply(&page(0, b"pre-p1", 1)), Ok(Render::Soon));
        stream.apply(&page(6, b"-p2", 2)).unwrap();
        stream.apply(&page(9, b"-p3", 3)).unwrap();
        assert_eq!(stream.bytes, b"pre-p1-p2-p3");
        let done = HelperEvent::Done {
            generation: 0,
            pages: 3,
            ms: 1.0,
            revision: 4,
        };
        assert_eq!(stream.apply(&done), Ok(Render::Now));
        assert!(stream.complete);
        let rollback = HelperEvent::Rollback {
            generation: 1,
            page: 1,
            length: 6,
            revision: 5,
            sync_length: 0,
        };
        assert_eq!(stream.apply(&rollback), Ok(Render::None));
        assert_eq!((stream.bytes.as_slice(), stream.pages), (&b"pre-p1"[..], 1));
        assert!(!stream.complete);
        // The first page after a rollback is the edited one: render it at once.
        assert_eq!(stream.apply(&page(6, b"-P2", 2)), Ok(Render::Now));
        assert_eq!(stream.apply(&page(9, b"-P3", 3)), Ok(Render::Soon));
        stream.bytes.truncate(9);
        assert_eq!(stream.bytes, b"pre-p1-P2");
        assert!(stream.apply(&page(3, b"gap", 3)).is_err());
        assert!(stream
            .apply(&HelperEvent::Rollback {
                generation: 2,
                page: 9,
                length: 99,
                revision: 0,
                sync_length: 0,
            })
            .is_err());
    }

    #[test]
    fn keeps_synctex_in_step_with_rollbacks() {
        let mut stream = XdvStream::default();
        let sync = |offset: usize, bytes: &[u8]| HelperEvent::Sync {
            offset,
            data: base64::engine::general_purpose::STANDARD.encode(bytes),
        };
        assert_eq!(stream.apply(&sync(0, b"head{1}1")), Ok(Render::None));
        assert_eq!(stream.apply(&sync(8, b"{2}2")), Ok(Render::None));
        assert!(stream.apply(&sync(3, b"gap")).is_err());
        stream.bytes = b"pre-p1-p2".to_vec();
        let rollback = HelperEvent::Rollback {
            generation: 1,
            page: 1,
            length: 6,
            revision: 1,
            sync_length: 8,
        };
        stream.apply(&rollback).unwrap();
        assert_eq!(stream.sync, b"head{1}1");
        stream.reset();
        assert!(stream.sync.is_empty());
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
        let line = edit_line("a.tex", "x \"y\"\n", 7).unwrap();
        assert!(line.ends_with(b"\n"));
        let parsed: serde_json::Value = serde_json::from_slice(&line).unwrap();
        assert_eq!(parsed["text"], "x \"y\"\n");
    }
}
