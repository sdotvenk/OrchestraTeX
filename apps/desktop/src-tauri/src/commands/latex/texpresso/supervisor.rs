use crate::commands::{fs, util};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Mutex,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout},
    sync::{mpsc, oneshot, watch},
    task::JoinHandle,
    time::{sleep, timeout},
};

const WARM_TIMEOUT_MS: u64 = 350;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(5);
const COOLDOWN: Duration = Duration::from_secs(5);
const MAX_IMAGE: usize = 16 * 1024 * 1024;
const MAX_BUFFERS: usize = 256;
const MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderRequest {
    directory: String,
    main_file: String,
    #[serde(default)]
    buffers: BTreeMap<PathBuf, String>,
    #[serde(default)]
    rescan: bool,
    #[serde(default)]
    restart: bool,
    #[serde(default)]
    page: u32,
    pixel_width: Option<u32>,
    #[serde(default)]
    svg: bool,
    timeout_ms: Option<u64>,
}

#[derive(Clone)]
enum Update {
    Stop,
    Invalidate,
    Render(RenderRequest),
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Disabled,
    Updating,
    Alive,
    Dead,
    Restarting,
    Fallback,
}

#[derive(Default)]
struct Recovery {
    failures: u32,
}

impl Recovery {
    fn failed(&mut self) -> &'static [Status] {
        self.failures = self.failures.saturating_add(1);
        if self.failures == 1 {
            &[Status::Dead, Status::Restarting, Status::Fallback]
        } else {
            &[Status::Fallback]
        }
    }

    fn recovered(&mut self) -> Status {
        self.failures = 0;
        Status::Alive
    }

    fn needs_cooldown(&self) -> bool {
        self.failures > 1
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct StateEvent {
    generation: u64,
    status: Status,
    stale: bool,
    reason: Option<String>,
}

fn emit_status(app: &AppHandle, generation: u64, status: Status, reason: Option<&str>) {
    let _ = app.emit_to(
        "main",
        "latex-texpresso-state",
        StateEvent {
            generation,
            status,
            stale: status != Status::Alive,
            reason: reason.map(str::to_owned),
        },
    );
}

#[derive(Default)]
pub struct Supervisor(Mutex<Control>);

#[derive(Default)]
struct Control {
    generation: u64,
    worker: Option<WorkerChannel>,
}

struct WorkerChannel {
    updates: watch::Sender<(u64, Update)>,
    searches: mpsc::Sender<Search>,
    task: JoinHandle<()>,
}

#[derive(Deserialize)]
#[serde(tag = "direction", rename_all = "camelCase")]
pub enum SearchQuery {
    Inverse { x: f64, y: f64 },
    Forward { file: PathBuf, line: u32 },
}

struct Search {
    generation: u64,
    frame_id: String,
    query: SearchQuery,
    reply: oneshot::Sender<Result<Value, String>>,
}

#[tauri::command]
pub async fn latex_texpresso_synctex(
    supervisor: State<'_, Supervisor>,
    generation: u64,
    frame_id: String,
    query: SearchQuery,
) -> Result<Value, String> {
    let (reply, result) = oneshot::channel();
    {
        let control = supervisor.0.lock().map_err(|e| e.to_string())?;
        if control.generation != generation {
            return Err("TeXpresso preview has changed".into());
        }
        control
            .worker
            .as_ref()
            .ok_or("TeXpresso is inactive")?
            .searches
            .try_send(Search {
                generation,
                frame_id,
                query,
                reply,
            })
            .map_err(|_| "TeXpresso is busy")?;
    }
    result.await.map_err(|_| "TeXpresso stopped")?
}

impl Supervisor {
    pub async fn shutdown(&self) {
        let worker = self
            .0
            .lock()
            .ok()
            .and_then(|mut control| control.worker.take());
        if let Some(worker) = worker {
            drop(worker.updates);
            let _ = worker.task.await;
        }
    }
}

#[tauri::command]
pub async fn latex_texpresso_update(
    app: AppHandle,
    supervisor: State<'_, Supervisor>,
    generation: u64,
    enabled: bool,
    request: Option<RenderRequest>,
) -> Result<(), String> {
    let _approval = super::OPT_IN_WRITES.lock().await;
    if enabled {
        super::approved_executable(&app).await?;
    }
    let mut control = supervisor.0.lock().map_err(|e| e.to_string())?;
    if generation <= control.generation {
        return Ok(());
    }
    control.generation = generation;
    if control.worker.is_none() && enabled {
        let (sender, receiver) = watch::channel((0, Update::Stop));
        let (searches, search_rx) = mpsc::channel(1);
        let task = tokio::spawn(supervise(app.clone(), receiver, search_rx));
        control.worker = Some(WorkerChannel {
            updates: sender,
            searches,
            task,
        });
    }
    if let Some(worker) = &control.worker {
        let update = match (enabled, request) {
            (false, _) => Update::Stop,
            (true, None) => Update::Invalidate,
            (true, Some(request)) => Update::Render(request),
        };
        let status = if enabled {
            Status::Updating
        } else {
            Status::Disabled
        };
        emit_status(&app, generation, status, None);
        worker.updates.send_replace((generation, update));
    }
    Ok(())
}

fn validate_buffers(buffers: &BTreeMap<PathBuf, String>) -> Result<(), String> {
    if buffers.len() > MAX_BUFFERS
        || buffers
            .values()
            .try_fold(0usize, |sum, text| sum.checked_add(text.len()))
            .is_none_or(|size| size > MAX_BUFFER_BYTES)
    {
        return Err("Preview buffers exceed the size limit".into());
    }
    for path in buffers.keys() {
        if path
            .components()
            .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
            || !path
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("tex"))
        {
            return Err("Preview buffers must be TeX source files outside Git metadata".into());
        }
    }
    Ok(())
}

struct Document {
    root: PathBuf,
    main: PathBuf,
    buffers: BTreeMap<PathBuf, String>,
}

impl Document {
    async fn resolve(app: &AppHandle, request: &RenderRequest) -> Result<Self, String> {
        let state = app.state::<Mutex<fs::ProjectState>>();
        let current = super::super::snapshot_project_path(&state)?;
        validate_buffers(&request.buffers)?;
        let request = request.clone();
        tokio::task::spawn_blocking(move || {
            let root = dunce::canonicalize(current).map_err(|e| e.to_string())?;
            if dunce::canonicalize(request.directory).map_err(|e| e.to_string())? != root {
                return Err("Preview directory must be the open project".into());
            }
            super::super::validate_relative_main_file(&request.main_file)?;
            let main = util::canonical_project_file(&root, Path::new(&request.main_file))?;
            if !main
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("tex"))
            {
                return Err("Select a .tex main file".into());
            }
            let mut buffers = BTreeMap::new();
            for (path, content) in request.buffers {
                let path = util::canonical_project_file(&root, &path)?;
                if path
                    .strip_prefix(&root)
                    .map_err(|_| "Preview source outside project")?
                    .components()
                    .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
                {
                    return Err("Preview source cannot be Git metadata".into());
                }
                if path.to_str().is_none() {
                    return Err("Preview source path must be valid Unicode".into());
                }
                buffers.insert(path, content);
            }
            Ok(Self {
                root,
                main,
                buffers,
            })
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

struct Session {
    child: Child,
    pid: u32,
    input: ChildStdin,
    messages: mpsc::Receiver<Message>,
    stdout: JoinHandle<()>,
    stderr: JoinHandle<()>,
    root: PathBuf,
    main: PathBuf,
    buffers: BTreeMap<PathBuf, String>,
    last_page: Option<u32>,
    svg: bool,
    sequence: u64,
    search_id: u32,
    synctex_precision: bool,
}

impl Session {
    fn spawn(mut command: tokio::process::Command, document: &Document) -> Result<Self, String> {
        let mut child = command
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("Could not start TeXpresso: {e}"))?;
        let pid = child.id().ok_or("TeXpresso exited during launch")?;
        let input = child.stdin.take().ok_or("Missing TeXpresso stdin")?;
        let output = child.stdout.take().ok_or("Missing TeXpresso stdout")?;
        let mut errors = child.stderr.take().ok_or("Missing TeXpresso stderr")?;
        let (sender, messages) = mpsc::channel(8);
        let stdout = tokio::spawn(read_messages(output, sender));
        let stderr = tokio::spawn(async move {
            let _ = tokio::io::copy(&mut errors, &mut tokio::io::sink()).await;
        });
        Ok(Self {
            child,
            pid,
            input,
            messages,
            stdout,
            stderr,
            root: document.root.clone(),
            main: document.main.clone(),
            buffers: BTreeMap::new(),
            last_page: None,
            svg: false,
            sequence: 0,
            search_id: 0,
            synctex_precision: false,
        })
    }

    async fn start(app: &AppHandle, document: &Document) -> Result<Self, String> {
        let status = super::latex_detect_texpresso(app.clone()).await;
        if !status.available {
            return Err(status
                .reason
                .unwrap_or_else(|| "TeXpresso unavailable".into()));
        }
        let path = status.path.ok_or("TeXpresso path missing")?;
        let mut command = util::command(&path);
        // Use the same Tectonic bundle provider as the H3 spike.
        command.args(["-headless", "-json", "-tectonic"]);
        if status.parent_watch {
            command.arg("-watch-parent");
        }
        command.arg(&document.main);
        command.current_dir(
            document
                .main
                .parent()
                .ok_or("Missing preview working directory")?,
        );
        command.env("PATH", super::super::build_tex_env_path());
        let mut session = Self::spawn(command, document)?;
        session.svg = status.svg;
        session.synctex_precision = status.synctex_precision;
        Ok(session)
    }

    async fn stop(mut self) {
        let _ = util::command("/bin/kill")
            .args(["-KILL", "--", &format!("-{}", self.pid)])
            .status()
            .await;
        let _ = self.child.kill().await;
        self.stdout.abort();
        self.stderr.abort();
    }

    async fn send(&mut self, value: Value) -> Result<(), String> {
        let mut line = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        line.push(b'\n');
        self.input
            .write_all(&line)
            .await
            .map_err(|e| format!("TeXpresso input failed: {e}"))
    }

    async fn recv(&mut self) -> Result<Message, String> {
        tokio::select! {
            biased;
            status = self.child.wait() => Err(match status {
                Ok(status) => format!("TeXpresso exited ({status})"),
                Err(error) => format!("Could not wait for TeXpresso: {error}"),
            }),
            message = self.messages.recv() => message.ok_or_else(|| "TeXpresso closed stdout".into()),
        }
    }

    async fn wait_for_failure(&mut self) -> String {
        loop {
            match self.recv().await {
                Err(error) | Ok(Message::Broken(error)) => return error,
                Ok(Message::Notice(value))
                    if matches!(value[0].as_str(), Some("preview-stopped" | "engine-error")) =>
                {
                    return "TeXpresso worker stopped".into()
                }
                _ => {}
            }
        }
    }

    async fn search(&mut self, image: &Image, query: SearchQuery) -> Result<Value, String> {
        if !self.synctex_precision {
            return Err("TeXpresso does not support precise SyncTeX".into());
        }
        self.search_id = self
            .search_id
            .checked_add(1)
            .ok_or("Too many SyncTeX queries")?;
        let id = self.search_id;
        let (command, response) = match query {
            SearchQuery::Inverse { x, y } => {
                let [left, top, right, bottom] = image.bounds;
                if !(left..=right).contains(&x) || !(top..=bottom).contains(&y) {
                    return Err("Position is outside the preview page".into());
                }
                (
                    json!([
                        "preview-inverse-precise",
                        id,
                        image.revision,
                        image.sequence,
                        image.page,
                        x,
                        y,
                        null,
                        false
                    ]),
                    "preview-inverse-result",
                )
            }
            SearchQuery::Forward { file, line } => {
                let file = self.project_source(&file).await?;
                (
                    json!(["preview-search-precise", id, file, line, image.sequence, 0]),
                    "preview-source-precise",
                )
            }
        };
        self.send(command).await?;
        loop {
            let value = match self.recv().await? {
                Message::Notice(value) => value,
                Message::Broken(error) => return Err(error),
                _ => continue,
            };
            if value[1].as_u64() != Some(u64::from(id)) {
                continue;
            }
            if response == "preview-source-precise" && value[0] == "preview-cancelled" {
                return Err("TeXpresso forward search was cancelled".into());
            }
            if value[0] != response {
                continue;
            }
            if value[3].as_u64() != Some(image.sequence) {
                return Err("TeXpresso source has changed".into());
            }
            if response == "preview-inverse-result" {
                if value[2].as_u64() != Some(image.revision)
                    || value[4].as_u64() != Some(u64::from(image.page))
                {
                    return Err("TeXpresso image has changed".into());
                }
                let location = &value[5];
                let file = location["file"]
                    .as_str()
                    .ok_or("No source at this position")?;
                let file = self.project_source(Path::new(file)).await?;
                let line = location["line"]
                    .as_u64()
                    .and_then(|line| u32::try_from(line).ok())
                    .filter(|line| *line > 0)
                    .ok_or("Invalid SyncTeX line")?;
                let mut refined = line;
                if let Some(word) = location["word"].as_str().filter(|word| !word.is_empty()) {
                    if let Some(text) = self.buffers.get(&file) {
                        refined = refine_source_line(text, line, word);
                    } else if let Ok(source) = tokio::fs::File::open(&file).await {
                        let mut text = String::new();
                        if source
                            .take(MAX_BUFFER_BYTES as u64 + 1)
                            .read_to_string(&mut text)
                            .await
                            .is_ok()
                            && text.len() <= MAX_BUFFER_BYTES
                        {
                            refined = refine_source_line(&text, line, word);
                        }
                    }
                }
                return Ok(json!({
                    "file": file.strip_prefix(&self.root).map_err(|e| e.to_string())?,
                    "line": refined,
                    "column": if refined == line { location["column"].as_u64().unwrap_or(0) } else { 0 }
                }));
            }
            // Forward search may compile further pages for the same source sequence.
            if let (Some(page), Some(x), Some(y)) =
                (value[4].as_u64(), value[5].as_f64(), value[6].as_f64())
            {
                if page <= 100_000 {
                    return Ok(json!({ "page": page, "x": x, "y": y, "revision": value[2] }));
                }
            }
            return Err("No preview position for this source line".into());
        }
    }

    async fn project_source(&self, path: &Path) -> Result<PathBuf, String> {
        let root = self.root.clone();
        let path = path.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let path = util::canonical_project_file(&root, &path)?;
            if path.to_str().is_none() {
                return Err("SyncTeX source path must be valid Unicode".into());
            }
            Ok(path)
        })
        .await
        .map_err(|e| e.to_string())?
    }

    async fn render(
        &mut self,
        request: &RenderRequest,
        document: &Document,
        sequence: u64,
    ) -> Result<(Image, Vec<u8>), String> {
        let deadline = if self.last_page == Some(request.page) {
            Duration::from_millis(
                request
                    .timeout_ms
                    .unwrap_or(WARM_TIMEOUT_MS)
                    .clamp(50, 5000),
            )
        } else {
            STARTUP_TIMEOUT
        };
        let image = timeout(deadline, self.render_inner(request, document, sequence))
            .await
            .map_err(|_| "TeXpresso did not render before the deadline".to_string())??;
        self.last_page = Some(request.page);
        Ok(image)
    }

    async fn render_inner(
        &mut self,
        request: &RenderRequest,
        document: &Document,
        sequence: u64,
    ) -> Result<(Image, Vec<u8>), String> {
        self.send(json!(["pause"])).await?;
        for (path, old) in std::mem::take(&mut self.buffers) {
            match document.buffers.get(&path) {
                Some(new) if *new != old => {
                    // Byte ranges preserve TeXpresso's raw UTF-8 source offsets.
                    self.send(json!(["change", path, 0, old.len(), new]))
                        .await?;
                }
                None => self.send(json!(["close", path])).await?,
                _ => {}
            }
            if let Some(new) = document.buffers.get(&path) {
                self.buffers.insert(path, new.clone());
            }
        }
        for (path, text) in &document.buffers {
            if !self.buffers.contains_key(path) {
                self.send(json!(["open", path, text])).await?;
            }
        }
        self.buffers.clone_from(&document.buffers);
        if request.rescan {
            self.send(json!(["rescan"])).await?;
        }
        self.send(json!(["preview-barrier", sequence])).await?;
        self.send(json!(["resume"])).await?;
        let mut requested = None;
        let width = request.pixel_width.unwrap_or(900).clamp(1, 4096);
        let render = if request.svg && self.svg {
            "preview-svg"
        } else {
            "preview-render"
        };
        loop {
            match self.recv().await? {
                Message::Image(image, bytes)
                    if image.sequence == sequence
                        && image.page == request.page
                        && requested == Some((image.request_id, image.revision)) =>
                {
                    return Ok((image, bytes))
                }
                Message::Notice(value) => {
                    let kind = value[0].as_str().unwrap_or_default();
                    match kind {
                        "engine-error" => return Err("TeXpresso reported an engine failure".into()),
                        "preview-stopped" if value[2].as_u64() == Some(sequence) => {
                            return Err("TeXpresso worker stopped".into());
                        }
                        "preview-error"
                            if requested.is_some_and(|(id, _)| value[1].as_u64() == Some(id)) =>
                        {
                            return Err("TeXpresso could not export the page".into());
                        }
                        "preview-retry"
                            if requested.is_some_and(|(id, _)| value[1].as_u64() == Some(id)) =>
                        {
                            requested = None;
                        }
                        "preview-state" | "preview-invalidated"
                            if value[2].as_u64() == Some(sequence) =>
                        {
                            if let Some(revision) = value[1].as_u64() {
                                if requested.is_none_or(|(_, old)| revision != old) {
                                    // Within a source sequence, new snapshot revisions also
                                    // require distinct render request IDs.
                                    let id = revision + 1;
                                    self.send(json!([
                                        render,
                                        id,
                                        request.page,
                                        width,
                                        revision,
                                        sequence
                                    ]))
                                    .await?;
                                    requested = Some((id, revision));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                Message::Broken(error) => return Err(error),
                _ => {}
            }
        }
    }
}

// XeTeX can associate a paragraph box with a nearby source line. Use the
// renderer's clicked word only when it matches a single nearby source line.
fn refine_source_line(text: &str, line: u32, word: &str) -> u32 {
    const RADIUS: u32 = 12;
    let start = line.saturating_sub(RADIUS).max(1);
    let is_word_char = |ch: char| ch.is_alphanumeric() || ch == '_';
    let mut matches = text
        .lines()
        .skip((start - 1) as usize)
        .take((line.saturating_add(RADIUS) - start + 1) as usize)
        .enumerate()
        .filter(|(_, source)| {
            source.match_indices(word).any(|(offset, _)| {
                !source[..offset]
                    .chars()
                    .next_back()
                    .is_some_and(is_word_char)
                    && !source[offset + word.len()..]
                        .chars()
                        .next()
                        .is_some_and(is_word_char)
            })
        });
    match (matches.next(), matches.next()) {
        (Some((offset, _)), None) => start + offset as u32,
        _ => line,
    }
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Image {
    request_id: u64,
    revision: u64,
    sequence: u64,
    page: u32,
    bounds: [f64; 4],
    width: u32,
    height: u32,
    mime: String,
    byte_length: usize,
}

enum Message {
    Notice(Value),
    Image(Image, Vec<u8>),
    Broken(String),
}

async fn read_messages(output: ChildStdout, sender: mpsc::Sender<Message>) {
    let mut reader = BufReader::new(output);
    loop {
        let message = read_message(&mut reader)
            .await
            .unwrap_or_else(|error| Message::Broken(format!("TeXpresso output failed: {error}")));
        let broken = matches!(message, Message::Broken(_));
        if sender.send(message).await.is_err() || broken {
            return;
        }
    }
}

async fn read_message(reader: &mut BufReader<ChildStdout>) -> io::Result<Message> {
    let mut line = Vec::new();
    reader
        .take(1024 * 1024)
        .read_until(b'\n', &mut line)
        .await?;
    if line.last() != Some(&b'\n') {
        return Err(io::Error::other("Missing or oversized protocol header"));
    }
    let value: Value = serde_json::from_slice(&line)?;
    if !value.is_array() {
        return Err(io::Error::other("Invalid protocol notification"));
    }
    if value[0] != "preview-image" {
        return Ok(Message::Notice(value));
    }
    let image: Image = serde_json::from_value(value[1].clone())?;
    if !(1..=MAX_IMAGE).contains(&image.byte_length)
        || !matches!(image.mime.as_str(), "image/png" | "image/svg+xml")
    {
        return Err(io::Error::other("Invalid image framing"));
    }
    let mut bytes = vec![0; image.byte_length];
    reader.read_exact(&mut bytes).await?;
    Ok(Message::Image(image, bytes))
}

async fn supervise(
    app: AppHandle,
    mut updates: watch::Receiver<(u64, Update)>,
    mut searches: mpsc::Receiver<Search>,
) {
    let mut worker = PreviewWorker::default();
    let mut recovery = Recovery::default();
    loop {
        let (generation, update) = updates.borrow_and_update().clone();
        let mut displayed = None;
        let error = match update {
            Update::Stop => {
                worker.stop().await;
                recovery = Recovery::default();
                None
            }
            Update::Invalidate => None,
            Update::Render(request) => match tokio::select! {
                result = worker.render(&app, generation, &request) => Some(result),
                _ = updates.changed() => None,
            } {
                None => {
                    worker.stop_session().await;
                    if updates.has_changed().is_err() {
                        break;
                    }
                    continue;
                }
                Some(result) => match result {
                    Ok(page) => {
                        if matches!(updates.has_changed(), Ok(false)) {
                            displayed = Some((page.frame_id.clone(), page.image.clone()));
                            let _ = app.emit_to("main", "latex-texpresso-page", page);
                            emit_status(&app, generation, recovery.recovered(), None);
                        }
                        None
                    }
                    Err(error) => Some(error),
                },
            },
        };

        if let Some(reason) = error {
            worker.stop_session().await;
            if !matches!(updates.has_changed(), Ok(false)) {
                if updates.has_changed().is_err() {
                    break;
                }
                continue;
            }
            for &status in recovery.failed() {
                emit_status(&app, generation, status, Some(&reason));
            }
            if recovery.needs_cooldown() {
                // Keep accepting new source snapshots during the cooldown. The
                // next attempt uses whichever snapshot is then current.
                tokio::select! {
                    _ = sleep(COOLDOWN) => {}
                    _ = updates.wait_for(|(_, update)| matches!(update, Update::Stop)) => {}
                }
                if updates.has_changed().is_err() {
                    break;
                }
            }
            continue;
        }

        let failure = loop {
            tokio::select! {
                changed = updates.changed() => {
                    if changed.is_err() {
                        worker.stop().await;
                        return;
                    }
                    break None;
                }
                Some(search) = searches.recv() => {
                    let result = match (&mut worker.session, &displayed) {
                        (Some(session), Some((frame_id, image)))
                            if search.generation == generation && search.frame_id == *frame_id =>
                        {
                            let project_is_current = |root: &Path| {
                                super::super::snapshot_project_path(&app.state::<Mutex<fs::ProjectState>>())
                                    .is_ok_and(|project| Path::new(&project) == root)
                            };
                            if !project_is_current(&session.root) {
                                let _ = search.reply.send(Err("Preview project changed".into()));
                                continue;
                            }
                            let mut changes = updates.clone();
                            let result = tokio::select! {
                                result = timeout(STARTUP_TIMEOUT, session.search(image, search.query)) =>
                                    result.unwrap_or_else(|_| Err("TeXpresso SyncTeX timed out".into())),
                                _ = changes.changed() =>
                                    Err("TeXpresso preview has changed".into()),
                            };
                            if project_is_current(&session.root) {
                                result
                            } else {
                                Err("Preview project changed".into())
                            }
                        }
                        _ => Err("TeXpresso preview is stale".into()),
                    };
                    let result = if matches!(updates.has_changed(), Ok(false)) {
                        result
                    } else {
                        Err("TeXpresso preview has changed".into())
                    };
                    let _ = search.reply.send(result);
                }
                reason = async {
                    match &mut worker.session {
                        Some(session) => session.wait_for_failure().await,
                        None => std::future::pending().await,
                    }
                } => break Some(reason),
            }
        };
        let Some(failure) = failure else { continue };
        worker.stop_session().await;
        if matches!(updates.has_changed(), Ok(false)) {
            for &status in recovery.failed() {
                emit_status(&app, generation, status, Some(&failure));
            }
        }
    }
    worker.stop().await;
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PageEvent {
    generation: u64,
    frame_id: String,
    #[serde(flatten)]
    image: Image,
    data_url: String,
}

#[derive(Default)]
struct PreviewWorker {
    session: Option<Session>,
}

impl PreviewWorker {
    async fn stop_session(&mut self) {
        if let Some(session) = self.session.take() {
            session.stop().await;
        }
    }

    async fn stop(&mut self) {
        self.stop_session().await;
    }

    async fn render(
        &mut self,
        app: &AppHandle,
        generation: u64,
        request: &RenderRequest,
    ) -> Result<PageEvent, String> {
        let document = Document::resolve(app, request).await?;
        if self.session.as_ref().is_some_and(|session| {
            request.restart || session.root != document.root || session.main != document.main
        }) {
            self.stop_session().await;
        }
        if self.session.is_none() {
            self.session = Some(Session::start(app, &document).await?);
        }
        let session = self.session.as_mut().ok_or("Missing TeXpresso session")?;
        session.sequence += 1;
        let (image, bytes) = session.render(request, &document, session.sequence).await?;
        let current = super::super::snapshot_project_path(&app.state::<Mutex<fs::ProjectState>>())?;
        if tokio::fs::canonicalize(current)
            .await
            .map_err(|e| e.to_string())?
            != document.root
        {
            return Err("Preview project changed".into());
        }

        let data_url = format!(
            "data:{};base64,{}",
            image.mime,
            crate::commands::agent::binary::encode_base64(&bytes)
        );
        Ok(PageEvent {
            generation,
            frame_id: uuid::Uuid::new_v4().to_string(),
            image,
            data_url,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clicked_word_refines_only_an_unambiguous_nearby_source_line() {
        let source = "First line.\nContains cinnabar.\nA cinnabarish color.";
        assert_eq!(refine_source_line(source, 3, "cinnabar"), 2);
        assert_eq!(refine_source_line(source, 16, "cinnabar"), 16);
        assert_eq!(refine_source_line(source, 3, "absent"), 3);
        assert_eq!(refine_source_line("cinnabar\ncinnabar\n", 3, "cinnabar"), 3);
    }

    #[test]
    fn buffer_limits_and_paths_are_enforced() {
        let mut buffers = BTreeMap::new();
        buffers.insert(PathBuf::from(".git/config.tex"), String::new());
        assert!(validate_buffers(&buffers).is_err());
        buffers.clear();
        buffers.insert(PathBuf::from("main.pdf"), String::new());
        assert!(validate_buffers(&buffers).is_err());
        buffers.clear();
        buffers.insert(PathBuf::from("main.tex"), "x".repeat(MAX_BUFFER_BYTES + 1));
        assert!(validate_buffers(&buffers).is_err());
        buffers.clear();
        for i in 0..=MAX_BUFFERS {
            buffers.insert(PathBuf::from(format!("{i}.tex")), String::new());
        }
        assert!(validate_buffers(&buffers).is_err());
    }

    #[test]
    fn worker_death_keeps_preview_stale_until_replacement_is_alive() {
        let mut recovery = Recovery::default();
        let mut states = vec![recovery.recovered()];
        states.extend(recovery.failed());
        assert!(!recovery.needs_cooldown());
        assert_eq!(recovery.failed(), [Status::Fallback]);
        assert!(recovery.needs_cooldown());
        states.push(recovery.recovered());
        assert!(!recovery.needs_cooldown());
        assert_eq!(
            states,
            [
                Status::Alive,
                Status::Dead,
                Status::Restarting,
                Status::Fallback,
                Status::Alive
            ]
        );
    }

    fn test_document() -> Document {
        Document {
            root: PathBuf::from("/tmp"),
            main: PathBuf::from("/tmp/main.tex"),
            buffers: BTreeMap::new(),
        }
    }

    fn test_request() -> RenderRequest {
        RenderRequest {
            directory: String::new(),
            main_file: String::new(),
            buffers: BTreeMap::new(),
            rescan: false,
            restart: false,
            page: 0,
            pixel_width: None,
            svg: false,
            timeout_ms: Some(50),
        }
    }

    #[tokio::test]
    async fn accepts_only_the_requested_revision_and_binary_body() {
        let mut command = util::command("/usr/bin/perl");
        command.args(["-e", r#"
            $| = 1;
            while (<STDIN>) {
                if (/"preview-barrier"/) {
                    print q(["preview-state",3,2,1,false,0]), "\n";
                }
                if (/"preview-render"/) {
                    for my $frame ([1, "stale"], [2, "fresh"]) {
                        my ($sequence, $body) = @$frame;
                        printf q(["preview-image",{"requestId":4,"revision":3,"sequence":%d,"page":0,"bounds":[0,0,1,1],"width":1,"height":1,"mime":"image/png","byteLength":5}]), $sequence;
                        print "\n", $body;
                    }
                }
            }
        "#]);
        let document = test_document();
        let mut session = Session::spawn(command, &document).unwrap();
        let result = session.render(&test_request(), &document, 2).await;
        session.stop().await;
        let (image, bytes) = result.unwrap();
        assert_eq!(image.sequence, 2);
        assert_eq!(bytes, b"fresh");
    }

    #[tokio::test]
    async fn update_interrupts_a_hung_render_and_stops_the_session() {
        let document = test_document();
        let mut command = util::command("/usr/bin/tail");
        command.args(["-f", "/dev/null"]);
        let mut session = Session::spawn(command, &document).unwrap();
        let (sender, mut updates) = watch::channel(false);
        sender.send(true).unwrap();
        let request = test_request();
        let interrupted = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::select! {
                _ = session.render(&request, &document, 1) => false,
                _ = updates.changed() => true,
            }
        })
        .await
        .unwrap();
        assert!(interrupted);
        session.stop().await;
    }

    #[tokio::test]
    async fn detects_driver_exit_while_a_descendant_holds_stdout_open() {
        let document = test_document();
        let mut command = util::command("/bin/sh");
        command.args(["-c", "sleep 30 & exit 7"]);
        let mut session = Session::spawn(command, &document).unwrap();
        let result = timeout(Duration::from_secs(1), session.wait_for_failure()).await;
        session.stop().await;
        assert!(matches!(result, Ok(reason) if reason.contains("exited") && reason.contains('7')));
    }

    #[tokio::test]
    async fn warm_watchdog_times_out_a_hung_child() {
        let document = test_document();
        // tail holds both pipes open but cannot acknowledge a preview request.
        let mut command = util::command("/usr/bin/tail");
        command.args(["-f", "/dev/null"]);
        let mut session = Session::spawn(command, &document).unwrap();
        session.last_page = Some(0);
        let result = session.render(&test_request(), &document, 1).await;
        session.stop().await;
        assert!(matches!(result, Err(error) if error.contains("deadline")));
    }
}
