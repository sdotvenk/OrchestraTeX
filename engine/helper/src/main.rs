//! `orchestratex-tex`: the live preview helper.
//!
//! Runs a checkpointing XeTeX engine over one document and talks JSON lines on
//! stdio. See `engine/README.md` for the protocol.

mod protocol;

use std::collections::{HashMap, HashSet};
use std::io::{Read, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, TryRecvError};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use orchestratex_engine_xetex::TexEngine;
use tectonic_bridge_core::{CoreBridgeLauncher, MinimalDriver};
use tectonic_io_base::{
    InputFeatures, InputHandle, InputOrigin, IoProvider, OpenResult, OutputHandle,
};
use tectonic_status_base::{plain::PlainStatusBackend, ChatterLevel, StatusBackend};

use orchestratex_texfiles::{Kind, Options, TexFiles};
use protocol::{emit, Event, Request};

type Shared = Arc<Mutex<Vec<u8>>>;

/// Everything the engine hooks need, shared with the I/O provider.
#[derive(Default)]
struct State {
    /// Project files by relative path; editor buffers replace their contents.
    project: HashMap<String, Shared>,
    /// Bytes read so far from each project file.
    consumed: HashMap<String, u64>,
    /// A project file was opened since the last checkpoint.
    opened_project_file: bool,
    /// When the last snapshot was taken.
    last_checkpoint: Option<Instant>,
    outputs: HashMap<String, Shared>,
    /// Names TeX tried to open for reading, so written files it reads back
    /// (`.aux`, `.toc`, `.out`) can be carried into the next pass.
    requested: HashSet<String>,
    /// Auxiliary files this helper carries between passes. They live in
    /// `project` so edits to them roll back like edits to sources, and a
    /// refresh from disk leaves them alone.
    carried: HashSet<String>,
    root: PathBuf,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

fn with_state<T>(f: impl FnOnce(&mut State) -> T) -> T {
    f(STATE.lock().unwrap().as_mut().expect("helper state"))
}

/// Record that TeX looked at `path`, so a change at its first byte rolls back
/// to before this point even if TeX reads nothing from it.
fn mark_opened(state: &mut State, path: &str) {
    let seen = state.consumed.entry(path.to_string()).or_insert(0);
    *seen = (*seen).max(1);
}

struct Reader {
    project_path: Option<String>,
    data: Shared,
    pos: u64,
}

impl Read for Reader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let data = self.data.lock().unwrap();
        let start = (self.pos as usize).min(data.len());
        let n = buf.len().min(data.len() - start);
        buf[..n].copy_from_slice(&data[start..start + n]);
        drop(data);
        self.pos += n as u64;
        if let Some(path) = &self.project_path {
            let pos = self.pos;
            with_state(|state| {
                let seen = state.consumed.entry(path.clone()).or_insert(0);
                *seen = (*seen).max(pos);
            });
        }
        Ok(n)
    }
}

impl InputFeatures for Reader {
    fn get_size(&mut self) -> tectonic_errors::Result<usize> {
        Ok(self.data.lock().unwrap().len())
    }

    fn try_seek(&mut self, pos: SeekFrom) -> tectonic_errors::Result<u64> {
        let len = self.data.lock().unwrap().len() as i64;
        self.pos = match pos {
            SeekFrom::Start(p) => p as i64,
            SeekFrom::Current(d) => self.pos as i64 + d,
            SeekFrom::End(d) => len + d,
        }
        .max(0) as u64;
        Ok(self.pos)
    }
}

/// Where a project file lives on disk, or None for TeX support files.
fn project_path(name: &str) -> Option<PathBuf> {
    let relative = name.trim_start_matches("./");
    with_state(|state| {
        state
            .project
            .contains_key(relative)
            .then(|| state.root.join(relative))
    })
}

struct Writer(Shared);

impl Write for Writer {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct Io {
    files: TexFiles,
    main: String,
    format: PathBuf,
    /// Extra virtual inputs, used when building the format.
    virtual_inputs: HashMap<String, Vec<u8>>,
}

impl Io {
    fn open(&mut self, name: &str) -> Option<InputHandle> {
        let relative = name.trim_start_matches("./").to_string();
        let project = with_state(|state| {
            state.requested.insert(relative.clone());
            let data = state.project.get(&relative).cloned();
            if data.is_some() {
                state.opened_project_file = true;
                mark_opened(state, &relative);
            }
            data
        });
        let (data, project_path) = match project {
            Some(data) => (data, Some(relative)),
            None => {
                // Files this run wrote, like the .aux that \enddocument reads back.
                let written = with_state(|state| {
                    state
                        .outputs
                        .get(&relative)
                        .map(|data| data.lock().unwrap().clone())
                });
                if let Some(bytes) = self.virtual_inputs.get(name) {
                    (Arc::new(Mutex::new(bytes.clone())), None)
                } else if let Some(bytes) = written {
                    (Arc::new(Mutex::new(bytes)), None)
                } else if let Some((_, bytes)) = self.files.read(name, Kind::Tex) {
                    (Arc::new(Mutex::new(bytes.to_vec())), None)
                } else {
                    // A missing file, like the first pass's `.aux`, counts as read
                    // from its start, so creating it rolls back to before this point.
                    with_state(|state| mark_opened(state, &relative));
                    return None;
                }
            }
        };
        Some(InputHandle::new(
            name,
            Reader {
                project_path,
                data,
                pos: 0,
            },
            InputOrigin::Filesystem,
        ))
    }
}

impl IoProvider for Io {
    fn output_open_name(&mut self, name: &str) -> OpenResult<OutputHandle> {
        let data: Shared = Arc::default();
        with_state(|state| state.outputs.insert(name.to_string(), data.clone()));
        OpenResult::Ok(OutputHandle::new(name, Writer(data)))
    }

    fn output_open_stdout(&mut self) -> OpenResult<OutputHandle> {
        OpenResult::Ok(OutputHandle::new("stdout", std::io::sink()))
    }

    fn input_open_name(
        &mut self,
        name: &str,
        _status: &mut dyn StatusBackend,
    ) -> OpenResult<InputHandle> {
        self.open(name)
            .map_or(OpenResult::NotAvailable, OpenResult::Ok)
    }

    fn input_open_primary(&mut self, _status: &mut dyn StatusBackend) -> OpenResult<InputHandle> {
        let main = self.main.clone();
        self.open(&main)
            .map_or(OpenResult::NotAvailable, OpenResult::Ok)
    }

    // Project files report their path on disk so SyncTeX records it and clicks
    // in the preview can find the source.
    fn input_open_name_with_abspath(
        &mut self,
        name: &str,
        status: &mut dyn StatusBackend,
    ) -> OpenResult<(InputHandle, Option<PathBuf>)> {
        match self.input_open_name(name, status) {
            OpenResult::Ok(handle) => OpenResult::Ok((handle, project_path(name))),
            OpenResult::Err(e) => OpenResult::Err(e),
            OpenResult::NotAvailable => OpenResult::NotAvailable,
        }
    }

    fn input_open_primary_with_abspath(
        &mut self,
        status: &mut dyn StatusBackend,
    ) -> OpenResult<(InputHandle, Option<PathBuf>)> {
        let main = self.main.clone();
        match self.input_open_primary(status) {
            OpenResult::Ok(handle) => OpenResult::Ok((handle, project_path(&main))),
            OpenResult::Err(e) => OpenResult::Err(e),
            OpenResult::NotAvailable => OpenResult::NotAvailable,
        }
    }

    fn input_open_format(
        &mut self,
        name: &str,
        _status: &mut dyn StatusBackend,
    ) -> OpenResult<InputHandle> {
        match std::fs::read(&self.format) {
            Ok(bytes) => OpenResult::Ok(InputHandle::new(
                name,
                Reader {
                    project_path: None,
                    data: Arc::new(Mutex::new(bytes)),
                    pos: 0,
                },
                InputOrigin::Other,
            )),
            Err(e) => OpenResult::Err(e.into()),
        }
    }
}

struct Snapshot {
    pages: i32,
    consumed: HashMap<String, u64>,
    outputs: HashMap<String, usize>,
    stream: usize,
}

struct Live {
    requests: Receiver<Request>,
    snapshots: Vec<Snapshot>,
    xdv: String,
    /// XDV bytes already sent to the client.
    sent: usize,
    /// The SyncTeX output and how much of it the client has.
    synctex: String,
    sync_sent: usize,
    generation: u64,
    /// Highest edit revision applied.
    revision: u64,
    started: Instant,
    pages_sent: i32,
    /// Passes run since the last request only because auxiliary files changed.
    aux_passes: u32,
}

static LIVE: Mutex<Option<Live>> = Mutex::new(None);

extern "C" {
    fn txp_set_hooks(
        checkpoint: Option<extern "C" fn(i32, i32) -> i32>,
        end: Option<extern "C" fn(i32) -> i32>,
    );
    fn txp_set_want_hook(want: Option<extern "C" fn() -> i32>);
    fn txp_dvi_total() -> usize;
    fn txp_dvi_pending(out: *mut u8, cap: usize) -> usize;
}

/// The XDV stream so far: bytes written to the file plus those still buffered.
fn xdv_stream(live: &Live) -> Vec<u8> {
    let mut stream = with_state(|state| {
        state
            .outputs
            .get(&live.xdv)
            .map(|data| data.lock().unwrap().clone())
            .unwrap_or_default()
    });
    let mut pending = vec![0u8; 1 << 16];
    // SAFETY: the buffer is writable for its full length; called on the engine thread.
    let n = unsafe { txp_dvi_pending(pending.as_mut_ptr(), pending.len()) };
    stream.extend_from_slice(&pending[..n]);
    stream
}

fn first_difference(old: &[u8], new: &[u8]) -> Option<usize> {
    let common = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    (common < old.len().max(new.len())).then_some(common)
}

/// Apply queued requests. Returns the snapshot to roll back to, `Err(())` to
/// shut down, or `Ok(None)` when nothing needs a rollback.
fn apply_requests(live: &mut Live, mut next: Option<Request>) -> Result<Option<usize>, ()> {
    let mut target: Option<usize> = None;
    let mut restart = None;
    loop {
        let request = match next.take() {
            Some(request) => request,
            None => match live.requests.try_recv() {
                Ok(request) => request,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return Err(()),
            },
        };
        live.aux_passes = 0;
        match request {
            Request::Shutdown => return Err(()),
            Request::Edit {
                path,
                text,
                revision,
            } => {
                live.revision = live.revision.max(revision);
                apply_edit(live, path, text.into_bytes(), &mut target, &mut restart);
            }
            Request::Refresh { revision, skip } => {
                live.revision = live.revision.max(revision);
                let (root, carried) =
                    with_state(|state| (state.root.clone(), state.carried.clone()));
                for (path, bytes) in read_project(&root) {
                    if !skip.contains(&path) && !carried.contains(&path) {
                        apply_edit(live, path, bytes, &mut target, &mut restart);
                    }
                }
            }
        }
    }
    if let Some(reason) = restart {
        emit(&Event::Restart { reason });
        return Err(());
    }
    Ok(target)
}

/// Replace a project file's contents and work out how far back the engine must go.
fn apply_edit(
    live: &Live,
    path: String,
    bytes: Vec<u8>,
    target: &mut Option<usize>,
    restart: &mut Option<String>,
) {
    let offset = with_state(|state| {
        let data = state.project.entry(path.clone()).or_default().clone();
        let mut current = data.lock().unwrap();
        let offset = first_difference(&current, &bytes);
        *current = bytes;
        offset
    });
    let Some(offset) = offset else { return };
    let latest = live.snapshots.len().saturating_sub(1);
    // The latest snapshot that had not yet read the edited byte.
    match live
        .snapshots
        .iter()
        .rposition(|s| s.consumed.get(&path).copied().unwrap_or(0) <= offset as u64)
    {
        Some(index) if index < latest || live_has_read(live, &path, offset) => {
            *target = Some(target.map_or(index, |t| t.min(index)));
        }
        Some(_) => {}
        None => *restart = Some(format!("edit in {path} precedes the first snapshot")),
    }
}

/// Whether the engine has read past `offset` in `path` since the latest snapshot.
fn live_has_read(_live: &Live, path: &str, offset: usize) -> bool {
    with_state(|state| state.consumed.get(path).copied().unwrap_or(0) > offset as u64)
}

fn roll_back(live: &mut Live, target: usize) -> i32 {
    live.snapshots.truncate(target + 1);
    let snap = &live.snapshots[target];
    with_state(|state| {
        state.consumed = snap.consumed.clone();
        for (name, data) in &state.outputs {
            let len = snap.outputs.get(name).copied().unwrap_or(0);
            data.lock().unwrap().truncate(len);
        }
    });
    live.generation += 1;
    live.sent = snap.stream;
    live.sync_sent = snap.outputs.get(&live.synctex).copied().unwrap_or(0);
    live.pages_sent = snap.pages;
    live.started = Instant::now();
    emit(&Event::Rollback {
        generation: live.generation,
        revision: live.revision,
        page: snap.pages,
        length: snap.stream,
        sync_length: live.sync_sent,
    });
    target as i32
}

/// Send the SyncTeX lines written since the last call, so the client can map
/// clicks on the pages it is about to receive back to the source.
fn emit_sync(live: &mut Live) {
    let data = with_state(|state| {
        state
            .outputs
            .get(&live.synctex)
            .map(|data| data.lock().unwrap().clone())
    });
    let Some(data) = data else { return };
    if data.len() > live.sync_sent {
        emit(&Event::Sync {
            offset: live.sync_sent,
            data: &data[live.sync_sent..],
        });
        live.sync_sent = data.len();
    }
}

/// Engine time between snapshots taken when TeX opens a package or class file.
const PACKAGE_CHECKPOINT_INTERVAL: std::time::Duration = std::time::Duration::from_millis(60);

/// Asked when TeX has just opened an input file. Snapshot after every project file,
/// and after package and class files at most every [`PACKAGE_CHECKPOINT_INTERVAL`],
/// so an edit in the preamble or on the title page rolls back past the slow package
/// loading instead of restarting the document.
extern "C" fn on_want_checkpoint() -> i32 {
    with_state(|state| {
        let project = std::mem::take(&mut state.opened_project_file);
        let due = state
            .last_checkpoint
            .is_none_or(|at| at.elapsed() >= PACKAGE_CHECKPOINT_INTERVAL);
        project || due
    }) as i32
}

extern "C" fn on_checkpoint(index: i32, pages: i32) -> i32 {
    let mut guard = LIVE.lock().unwrap();
    let live = guard.as_mut().unwrap();
    // SAFETY: called on the engine thread.
    let total = unsafe { txp_dvi_total() };
    let (consumed, outputs) = with_state(|state| {
        state.opened_project_file = false;
        state.last_checkpoint = Some(Instant::now());
        (
            state.consumed.clone(),
            state
                .outputs
                .iter()
                .map(|(k, v)| (k.clone(), v.lock().unwrap().len()))
                .collect(),
        )
    });
    debug_assert_eq!(index as usize, live.snapshots.len());
    live.snapshots.push(Snapshot {
        pages,
        consumed,
        outputs,
        stream: total,
    });
    if pages > live.pages_sent {
        emit_sync(live);
        let stream = xdv_stream(live);
        debug_assert_eq!(stream.len(), total);
        emit(&Event::Page {
            generation: live.generation,
            revision: live.revision,
            page: pages,
            offset: live.sent,
            data: &stream[live.sent.min(stream.len())..],
            ms: live.started.elapsed().as_secs_f64() * 1000.0,
        });
        live.sent = stream.len();
        live.pages_sent = pages;
    }
    match apply_requests(live, None) {
        Ok(Some(target)) => roll_back(live, target),
        Ok(None) => -1,
        Err(()) => std::process::exit(0),
    }
}

/// Most extra passes run after one request because auxiliary files changed.
/// Two settle cross-references and `remember picture` positions; a document
/// whose `.aux` never settles stops there, as latexmk would.
const MAX_AUX_PASSES: u32 = 2;

/// Carry the auxiliary files this pass wrote into the next one, the way a second
/// `xelatex` run reads the first run's `.aux`. Returns the snapshot to roll back
/// to when one changed since TeX read it.
fn carry_aux_files(live: &mut Live) -> Option<usize> {
    let written: Vec<(String, Vec<u8>)> = with_state(|state| {
        state
            .outputs
            .iter()
            .filter(|(name, _)| {
                **name != live.xdv && !name.ends_with(".log") && state.requested.contains(*name)
            })
            .map(|(name, data)| (name.clone(), data.lock().unwrap().clone()))
            .collect()
    });
    let mut target = None;
    let mut restart = None;
    for (name, bytes) in written {
        with_state(|state| state.carried.insert(name.clone()));
        apply_edit(live, name, bytes, &mut target, &mut restart);
    }
    // A file read before the first snapshot cannot be rolled back to; its new
    // contents are used the next time the document restarts.
    target.filter(|_| live.aux_passes < MAX_AUX_PASSES)
}

extern "C" fn on_end(pages: i32) -> i32 {
    let mut guard = LIVE.lock().unwrap();
    let live = guard.as_mut().unwrap();
    if let Some(target) = carry_aux_files(live) {
        live.aux_passes += 1;
        return roll_back(live, target);
    }
    emit_sync(live);
    let stream = xdv_stream(live);
    if stream.len() > live.sent {
        emit(&Event::Page {
            generation: live.generation,
            revision: live.revision,
            page: pages,
            offset: live.sent,
            data: &stream[live.sent..],
            ms: live.started.elapsed().as_secs_f64() * 1000.0,
        });
        live.sent = stream.len();
    }
    emit(&Event::Done {
        generation: live.generation,
        revision: live.revision,
        pages,
        ms: live.started.elapsed().as_secs_f64() * 1000.0,
    });
    loop {
        let Ok(request) = live.requests.recv() else {
            return -1;
        };
        match apply_requests(live, Some(request)) {
            Ok(Some(target)) => return roll_back(live, target),
            Ok(None) => continue,
            Err(()) => return -1,
        }
    }
}

struct Args {
    root: PathBuf,
    main: String,
    format: PathBuf,
    make_format: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut root = None;
    let mut main = None;
    let mut format = None;
    let mut make_format = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--root" => root = args.next().map(PathBuf::from),
            "--main" => main = args.next(),
            "--format" => format = args.next().map(PathBuf::from),
            "--make-format" => make_format = true,
            "--version" => {
                println!("orchestratex-tex {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument {other}")),
        }
    }
    let format = format.ok_or("--format is required")?;
    if make_format {
        return Ok(Args {
            root: PathBuf::new(),
            main: String::new(),
            format,
            make_format,
        });
    }
    Ok(Args {
        root: root.ok_or("--root is required")?,
        main: main.ok_or("--main is required")?,
        format,
        make_format,
    })
}

/// Build the XeLaTeX format with this engine, from the distribution's LaTeX kernel.
fn make_format(format: PathBuf) -> Result<(), String> {
    *STATE.lock().unwrap() = Some(State::default());
    let files = TexFiles::open(&Options::from_env()?)?;
    let mut virtual_inputs = HashMap::new();
    // Same as TeX Live's xelatex.ini.
    virtual_inputs.insert("xelatex.ini".to_string(), b"\\input latex.ltx\n".to_vec());
    let mut io = MinimalDriver::new(Io {
        files,
        main: "xelatex.ini".into(),
        format: PathBuf::new(),
        virtual_inputs,
    });
    let mut status = PlainStatusBackend::new(ChatterLevel::Minimal);
    let mut launcher = CoreBridgeLauncher::new(&mut io, &mut status);
    TexEngine::default()
        .initex_mode(true)
        .halt_on_error_mode(true)
        .process(&mut launcher, "UNUSED.fmt", "xelatex.ini")
        .map_err(|e| format!("format build failed: {e}"))?;
    let bytes = with_state(|state| {
        state
            .outputs
            .get("xelatex.fmt")
            .map(|data| data.lock().unwrap().clone())
    })
    .ok_or("the engine wrote no format")?;
    let pending = format.with_extension("fmt.partial");
    std::fs::write(&pending, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&pending, &format).map_err(|e| e.to_string())
}

fn load_project(root: &std::path::Path) -> HashMap<String, Shared> {
    read_project(root)
        .into_iter()
        .map(|(path, bytes)| (path, Arc::new(Mutex::new(bytes))))
        .collect()
}

/// Every file under the project root, skipping hidden directories.
fn read_project(root: &std::path::Path) -> Vec<(String, Vec<u8>)> {
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') || name == "node_modules" {
                continue;
            }
            if path.is_dir() {
                stack.push(path);
            } else if let (Ok(rel), Ok(bytes)) = (path.strip_prefix(root), std::fs::read(&path)) {
                let rel = rel.to_string_lossy().replace('\\', "/");
                files.push((rel, bytes));
            }
        }
    }
    files
}

/// Fontconfig as linked on Windows (vcpkg, static) has no fonts.conf, so it
/// would see no fonts and fontspec could not find system fonts by name. Point it
/// at a config that lists the Windows font folders, unless one is already set.
#[cfg(windows)]
fn configure_fontconfig() {
    if std::env::var_os("FONTCONFIG_FILE").is_some() {
        return;
    }
    let windir = std::env::var("WINDIR").unwrap_or_else(|_| r"C:\Windows".into());
    let mut dirs = vec![format!(r"{windir}\Fonts")];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        dirs.push(format!(r"{local}\Microsoft\Windows\Fonts"));
    }
    let base = std::env::temp_dir().join("orchestratex-fontconfig");
    let escape = |s: &str| {
        s.replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let mut conf = String::from("<?xml version=\"1.0\"?>\n<fontconfig>\n");
    for dir in &dirs {
        conf.push_str(&format!("  <dir>{}</dir>\n", escape(dir)));
    }
    conf.push_str(&format!(
        "  <cachedir>{}</cachedir>\n</fontconfig>\n",
        escape(&base.join("cache").to_string_lossy())
    ));
    let file = base.join("fonts.conf");
    let current = std::fs::read_to_string(&file).ok();
    if current.as_deref() != Some(conf.as_str())
        && (std::fs::create_dir_all(&base).is_err() || std::fs::write(&file, &conf).is_err())
    {
        return;
    }
    // Set before the engine starts any threads or touches fontconfig.
    std::env::set_var("FONTCONFIG_FILE", &file);
    // Fontconfig reads it with the static C runtime's getenv, whose copy of the
    // environment SetEnvironmentVariableW (std::env::set_var) does not update.
    extern "C" {
        fn _putenv_s(name: *const std::ffi::c_char, value: *const std::ffi::c_char) -> i32;
    }
    if let Ok(value) = std::ffi::CString::new(file.to_string_lossy().into_owned()) {
        // SAFETY: both strings are NUL-terminated; no other threads run yet.
        unsafe { _putenv_s(c"FONTCONFIG_FILE".as_ptr(), value.as_ptr()) };
    }
}

fn main() {
    #[cfg(windows)]
    configure_fontconfig();
    let args = match parse_args() {
        Ok(args) => args,
        Err(message) => {
            emit(&Event::Error { message });
            std::process::exit(2);
        }
    };
    if args.make_format {
        if let Err(message) = make_format(args.format) {
            emit(&Event::Error { message });
            std::process::exit(1);
        }
        return;
    }

    let files = match Options::from_env().and_then(|options| TexFiles::open(&options)) {
        Ok(files) => files,
        Err(message) => {
            emit(&Event::Error { message });
            std::process::exit(1);
        }
    };
    *STATE.lock().unwrap() = Some(State {
        project: load_project(&args.root),
        root: args.root.clone(),
        ..Default::default()
    });
    let stem = std::path::Path::new(&args.main)
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "texput".into());
    *LIVE.lock().unwrap() = Some(Live {
        requests: protocol::spawn_reader(),
        snapshots: Vec::new(),
        xdv: format!("{stem}.xdv"),
        sent: 0,
        synctex: format!("{stem}.synctex"),
        sync_sent: 0,
        generation: 0,
        revision: 0,
        started: Instant::now(),
        pages_sent: 0,
        aux_passes: 0,
    });
    // SAFETY: registers hooks before the engine starts, on the engine thread.
    unsafe {
        txp_set_hooks(Some(on_checkpoint), Some(on_end));
        txp_set_want_hook(Some(on_want_checkpoint));
    }
    emit(&Event::Ready {
        version: env!("CARGO_PKG_VERSION"),
    });

    let mut io = MinimalDriver::new(Io {
        files,
        main: args.main.clone(),
        format: args.format,
        virtual_inputs: HashMap::new(),
    });
    let mut status = PlainStatusBackend::new(ChatterLevel::Minimal);
    let mut launcher = CoreBridgeLauncher::new(&mut io, &mut status);
    launcher.with_expose_absolute_paths(true);
    let outcome = TexEngine::default()
        .halt_on_error_mode(false)
        .synctex(true)
        .process(&mut launcher, "xelatex.fmt", &args.main);
    if let Err(e) = outcome {
        emit(&Event::Error {
            message: e.to_string(),
        });
        std::process::exit(1);
    }
}
