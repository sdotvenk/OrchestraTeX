use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt, OpenOptionsSyncExt};
use cap_std::fs::{Dir, File, OpenOptions};
use notify::{
    event::{ModifyKind, RenameMode},
    Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tokio::fs;
use tokio::io::AsyncWriteExt;

#[derive(Debug, Serialize, Deserialize)]
pub struct FileNode {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub node_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FileNode>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileChangeEvent {
    pub path: String,
    pub kind: String,
}

pub struct WatcherState {
    watcher: Option<RecommendedWatcher>,
    last_events: Arc<Mutex<HashMap<String, Instant>>>,
}

impl Default for WatcherState {
    fn default() -> Self {
        Self {
            watcher: None,
            last_events: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

#[derive(Default)]
pub struct ProjectState {
    pub project_path: Option<String>,
    asset_scope: Option<tauri::scope::fs::Scope>,
}

pub(crate) fn validate_path_within_project(path: &str, project_path: &str) -> Result<(), String> {
    canonical_project_path(Path::new(path), project_path).map(|_| ())
}

pub(crate) fn canonical_project_path(path: &Path, project_path: &str) -> Result<PathBuf, String> {
    let root =
        dunce::canonicalize(project_path).map_err(|e| format!("Invalid project path: {e}"))?;
    canonical_path_in_project(path, &root)
}

pub(crate) fn canonical_path_in_project(path: &Path, root: &Path) -> Result<PathBuf, String> {
    if !root.is_absolute()
        || !path.is_absolute()
        || path.components().any(|part| part == Component::ParentDir)
    {
        return Err("Invalid absolute project path".into());
    }

    if let Ok(relative) = path.strip_prefix(root) {
        reject_git_metadata(relative)?;
    }

    // Keep the root selected by the caller and resolve only the candidate path.
    let mut ancestor = path;
    let mut missing = Vec::new();
    let canonical = loop {
        match std::fs::symlink_metadata(ancestor) {
            Ok(_) => {
                break dunce::canonicalize(ancestor)
                    .map_err(|e| format!("Invalid target path: {e}"))?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                missing.push(ancestor.file_name().ok_or("Invalid target path")?);
                ancestor = ancestor.parent().ok_or("Invalid parent directory")?;
            }
            Err(e) => return Err(format!("Invalid target path: {e}")),
        }
    };

    if !canonical.starts_with(root) {
        return Err("Access denied: path is outside project directory".into());
    }
    let mut canonical = canonical;
    canonical.extend(missing.into_iter().rev());
    reject_git_metadata(canonical.strip_prefix(root).map_err(|e| e.to_string())?)?;
    Ok(canonical)
}

fn reject_git_metadata(relative: &Path) -> Result<(), String> {
    if relative
        .components()
        .any(|component| component.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err("Git metadata is outside the project file scope".into());
    }
    Ok(())
}

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".next",
    "dist",
    "build",
    "__pycache__",
    ".cache",
    "out",
];

const DEBOUNCE_MS: u64 = 100;
const DEFAULT_TEXT_ENCODING: &str = "utf-8";
pub(crate) static PROJECT_WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn ensure_utf8_encoding(encoding: Option<&str>) -> Result<(), String> {
    let requested = encoding.unwrap_or(DEFAULT_TEXT_ENCODING).trim();
    let normalized = requested.to_ascii_lowercase();
    if normalized == "utf-8" || normalized == "utf8" {
        return Ok(());
    }
    Err(format!(
        "Unsupported encoding '{}'. Only UTF-8 is supported for text files.",
        requested
    ))
}

async fn write_utf8_file(path: &str, content: &str) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(path)
        .await
        .map_err(|e| e.to_string())?;

    // String in Rust is guaranteed UTF-8; write bytes directly as UTF-8 (no BOM).
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    file.flush().await.map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct OpenProject {
    path: String,
    files: Vec<FileNode>,
    aliases: Vec<String>,
}

const MAX_RECENT_PROJECTS: usize = 10;
static APPROVED_PROJECTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(crate) async fn validate_project_root(app: &AppHandle, root: &Path) -> Result<(), String> {
    for dir in [
        app.path().app_local_data_dir(),
        app.path().app_data_dir(),
        app.path().app_config_dir(),
    ] {
        let dir = dir.map_err(|error| error.to_string())?;
        fs::create_dir_all(&dir)
            .await
            .map_err(|error| error.to_string())?;
        let dir = dunce::canonicalize(dir).map_err(|error| error.to_string())?;
        if root.starts_with(&dir) || dir.starts_with(root) {
            return Err(
                "Select a project folder outside the application's settings and data directories"
                    .into(),
            );
        }
    }
    Ok(())
}

async fn approved_projects(app: &AppHandle) -> Result<(PathBuf, Vec<String>), String> {
    let dir = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let file = dir.join("approved-projects.json");
    let paths = match fs::read(&file).await {
        Ok(data) => serde_json::from_slice(&data).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.to_string()),
    };
    Ok((file, paths))
}

async fn save_approved_projects(file: &Path, paths: &[String]) -> Result<(), String> {
    fs::create_dir_all(file.parent().ok_or("Invalid app data directory")?)
        .await
        .map_err(|e| e.to_string())?;
    let temp = file.with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
    let contents = serde_json::to_vec(paths).map_err(|e| e.to_string())?;
    let result = async {
        fs::write(&temp, contents).await?;
        fs::rename(&temp, file).await
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_file(temp).await;
    }
    result.map_err(|e| e.to_string())
}

pub(crate) async fn remember_project(app: &AppHandle, root: &Path) -> Result<(), String> {
    let _guard = APPROVED_PROJECTS.lock().await;
    let (file, mut paths) = approved_projects(app).await?;
    let path = root
        .to_str()
        .ok_or("The project path must be valid Unicode")?;
    paths.retain(|entry| entry != path);
    paths.insert(0, path.to_owned());
    paths.truncate(MAX_RECENT_PROJECTS);
    save_approved_projects(&file, &paths).await
}

#[tauri::command]
pub async fn forget_recent_project(app: AppHandle, path: Option<String>) -> Result<(), String> {
    let _guard = APPROVED_PROJECTS.lock().await;
    let (file, mut paths) = approved_projects(&app).await?;
    paths.retain(|entry| path.as_ref().is_some_and(|path| entry != path));
    save_approved_projects(&file, &paths).await
}

async fn choose_project_folder(
    app: &AppHandle,
    title: &'static str,
    initial: Option<String>,
) -> Result<Option<PathBuf>, String> {
    let app = app.clone();
    let choice = tokio::task::spawn_blocking(move || {
        let mut dialog = app.dialog().file().set_title(title);
        if let Some(path) = initial.filter(|path| Path::new(path).is_absolute()) {
            dialog = dialog.set_directory(path);
        }
        dialog.blocking_pick_folder().map(|path| path.into_path())
    })
    .await
    .map_err(|e| e.to_string())?
    .transpose()
    .map_err(|e| e.to_string())?;

    match choice {
        Some(path) => dunce::canonicalize(path)
            .map(Some)
            .map_err(|e| e.to_string()),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn set_project_path(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    watcher: tauri::State<'_, Mutex<WatcherState>>,
    proposals: tauri::State<'_, super::proposal_scratch::ProposalPreviews>,
    path: Option<String>,
    recent_paths: Option<Vec<String>>,
) -> Result<Option<OpenProject>, String> {
    let (_, approved) = approved_projects(&app).await?;
    let recent = path
        .as_ref()
        .filter(|path| approved.contains(path))
        .and_then(|path| {
            dunce::canonicalize(path)
                .ok()
                .filter(|resolved| resolved.as_path() == Path::new(path))
        });
    let root = match recent {
        Some(root) => root,
        None => match choose_project_folder(&app, "Select LaTeX Project", path).await? {
            Some(root) => root,
            None => return Ok(None),
        },
    };
    let agents = app.state::<super::agent::AgentManagerState>();
    let _lifecycle = agents.lifecycle.write().await;
    let _write_guard = PROJECT_WRITES.lock().await;
    validate_project_root(&app, &root).await?;
    let root_text = root
        .to_str()
        .ok_or("The project path must be valid Unicode")?
        .to_owned();
    let files = get_file_tree_inner(&root_text, root_text.clone()).await?;
    let scope = tauri::scope::fs::Scope::new(&app, &app.config().app.security.asset_protocol.scope)
        .map_err(|e| e.to_string())?;
    scope
        .allow_directory(&root, true)
        .map_err(|e| e.to_string())?;
    remember_project(&app, &root).await?;
    let aliases = recent_paths
        .unwrap_or_default()
        .into_iter()
        .take(MAX_RECENT_PROJECTS)
        .filter(|path| {
            path != &root_text
                && Path::new(path).is_absolute()
                && dunce::canonicalize(path).is_ok_and(|canonical| canonical == root)
        })
        .collect();
    let switching = state
        .lock()
        .map_err(|e| e.to_string())?
        .project_path
        .as_deref()
        != Some(root_text.as_str());
    if switching {
        agents.shutdown_all(&app).await;
    }
    let changed = {
        let mut state = state.lock().map_err(|e| e.to_string())?;
        let changed = state.project_path.as_deref() != Some(root_text.as_str());
        if changed {
            stop_watch(watcher)?;
        }
        state.project_path = Some(root_text.clone());
        state.asset_scope = Some(scope);
        changed
    };
    if changed {
        proposals.clear().await;
    }
    super::artifact_preview::close_other_projects(&app, &root_text);
    Ok(Some(OpenProject {
        path: root_text,
        files,
        aliases,
    }))
}

pub(crate) async fn resolve_project_asset_path(
    app: &AppHandle,
    path: &Path,
) -> Result<(PathBuf, PathBuf), String> {
    let state = app.state::<Mutex<ProjectState>>();
    let project = open_project_path(&state)?;
    let main = Path::new(&project);
    let (root, relative) = if let Ok(relative) = path.strip_prefix(main) {
        if !state
            .lock()
            .map_err(|e| e.to_string())?
            .asset_scope
            .as_ref()
            .is_some_and(|scope| scope.is_allowed(path))
        {
            return Err("Asset is outside the current project scope".into());
        }
        (main.to_path_buf(), relative.to_path_buf())
    } else {
        let store = app
            .state::<super::agent::AgentManagerState>()
            .get_store(app)
            .await?;
        let mut resolved = None;
        for thread in store.list_threads(&project).await? {
            if let Some(workspace) = thread.workspace_path.as_deref() {
                if let Ok(relative) = path.strip_prefix(workspace) {
                    resolved = Some((
                        store.workspace_root(&project, &thread)?,
                        relative.to_path_buf(),
                    ));
                    break;
                }
            }
        }
        resolved.ok_or("Asset is outside the current project scope")?
    };
    if relative
        .components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err("Git metadata is outside the asset scope".into());
    }
    require_open_project(&state, &project)?;
    Ok((root, relative))
}

pub(crate) fn open_project_path(state: &Mutex<ProjectState>) -> Result<String, String> {
    let project = state
        .lock()
        .map_err(|e| e.to_string())?
        .project_path
        .clone()
        .ok_or("No project open")?;
    ensure_project_identity(Path::new(&project))?;
    Ok(project)
}

fn ensure_project_identity(path: &Path) -> Result<(), String> {
    let canonical = dunce::canonicalize(path).map_err(|e| format!("Invalid project path: {e}"))?;
    if canonical != path {
        return Err("The project folder moved. Open it again to continue".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn read_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<String, String> {
    let path = canonical_project_path(Path::new(&path), &open_project_path(&state)?)?;
    let metadata = fs::metadata(&path).await.map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err("Path must be a regular file".into());
    }
    fs::read_to_string(&path).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_file_bytes(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let path = canonical_project_path(Path::new(&path), &open_project_path(&state)?)?;
    Ok(tauri::ipc::Response::new(read_bytes(&path).await?))
}

async fn read_bytes(path: &Path) -> Result<Vec<u8>, String> {
    if !fs::metadata(path)
        .await
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("Path must be a regular file".into());
    }
    fs::read(path).await.map_err(|e| e.to_string())
}

fn open_relative_directory(root: &Dir, relative: &Path, create: bool) -> io::Result<Dir> {
    let mut dir = root.try_clone()?;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "Invalid directory path",
            ));
        };
        dir = match dir.open_dir_nofollow(name) {
            Err(error) if create && error.kind() == ErrorKind::NotFound => {
                match dir.create_dir(name) {
                    Ok(()) => {}
                    Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error),
                }
                dir.open_dir_nofollow(name)?
            }
            result => result?,
        };
    }
    Ok(dir)
}

fn open_path_volume(path: &Path) -> io::Result<(Dir, &Path)> {
    let volume = path
        .ancestors()
        .take_while(|path| path.has_root())
        .last()
        .filter(|volume| volume.is_absolute())
        .ok_or_else(|| io::Error::new(ErrorKind::InvalidInput, "Invalid absolute path"))?;
    Ok((
        Dir::open_ambient_dir(volume, cap_std::ambient_authority())?,
        path.strip_prefix(volume).map_err(io::Error::other)?,
    ))
}

fn open_absolute_directory(path: &Path) -> io::Result<Dir> {
    let (volume, relative) = open_path_volume(path)?;
    open_relative_directory(&volume, relative, false)
}

fn open_file_parent<'a>(root: &Dir, path: &'a Path, create: bool) -> io::Result<(Dir, &'a OsStr)> {
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::other("Invalid file name"))?;
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("Invalid parent directory"))?;
    Ok((open_relative_directory(root, parent, create)?, name))
}

fn open_regular_file(dir: &Dir, name: &OsStr, options: &mut OpenOptions) -> io::Result<File> {
    let file = dir.open_with(name, options.follow(FollowSymlinks::No).nonblock(true))?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("Path must be a regular file"));
    }
    Ok(file)
}

fn public_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('.'))
}

fn is_comment_source(path: &str) -> bool {
    public_relative_path(path)
        && Path::new(path)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| {
                matches!(
                    ext.to_ascii_lowercase().as_str(),
                    "tex" | "ltx" | "sty" | "cls" | "bib" | "dtx" | "ins"
                )
            })
}

#[tauri::command]
pub async fn read_review_file(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    project_path: String,
    path: String,
    thread_id: Option<String>,
) -> Result<Option<String>, String> {
    let limit = match path.as_str() {
        ".orchestratex/comments.json"
        | ".orchestratex/memory.md"
        | ".orchestratex/instructions.md" => 1024 * 1024,
        path if is_comment_source(path) => 2 * 1024 * 1024,
        _ => return Err("Invalid review file path".into()),
    };
    let project = require_open_project(&state, &project_path)?;
    let root = match thread_id {
        Some(id) if is_comment_source(&path) => {
            super::agent::thread_workspace(&app, &project, &id).await?
        }
        Some(_) => return Err("Only comment sources may be read from thread worktrees".into()),
        None => PathBuf::from(project),
    };
    tokio::task::spawn_blocking(move || {
        match read_bounded_project_file_inner(&root, Path::new(&path), limit) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|e| e.to_string()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_review_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    project_path: String,
    path: String,
    expected: Option<String>,
    content: String,
) -> Result<(), String> {
    const LIMIT: u64 = 1024 * 1024;
    if !matches!(
        path.as_str(),
        ".orchestratex/comments.json" | ".orchestratex/memory.md" | ".orchestratex/instructions.md"
    ) || content.len() as u64 > LIMIT
    {
        return Err("Invalid review file path or size".into());
    }
    let _guard = PROJECT_WRITES.lock().await;
    let project = require_open_project(&state, &project_path)?;
    tokio::task::spawn_blocking(move || {
        let root = open_absolute_directory(Path::new(&project)).map_err(|e| e.to_string())?;
        let (parent, name) =
            open_file_parent(&root, Path::new(&path), true).map_err(|e| e.to_string())?;
        let pending = format!(".review-{}.tmp", uuid::Uuid::new_v4());
        let mut file = open_regular_file(
            &parent,
            OsStr::new(&pending),
            OpenOptions::new().write(true).create_new(true),
        )
        .map_err(|e| e.to_string())?;
        let result = (|| {
            file.write_all(content.as_bytes())
                .map_err(|e| e.to_string())?;
            file.sync_all().map_err(|e| e.to_string())?;
            drop(file);
            let changed = "The file has changed since this edit was recorded";
            if let Some(expected) = expected {
                let current_file = open_regular_file(&parent, name, OpenOptions::new().read(true))
                    .map_err(|e| e.to_string())?;
                let mut current = Vec::new();
                current_file
                    .take(LIMIT + 1)
                    .read_to_end(&mut current)
                    .map_err(|e| e.to_string())?;
                if current != expected.as_bytes() {
                    return Err(changed.into());
                }
                parent
                    .rename(&pending, &parent, name)
                    .map_err(|e| e.to_string())
            } else {
                parent.hard_link(&pending, &parent, name).map_err(|e| {
                    if e.kind() == io::ErrorKind::AlreadyExists {
                        changed.into()
                    } else {
                        e.to_string()
                    }
                })
            }
        })();
        let _ = parent.remove_file(&pending);
        result
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn require_open_project(
    state: &Mutex<ProjectState>,
    requested: &str,
) -> Result<String, String> {
    let root = open_project_path(state)?;
    if dunce::canonicalize(requested).ok().as_deref() != Some(Path::new(&root)) {
        return Err("The requested project is not open".into());
    }
    Ok(root)
}

/// Read a project-relative attachment without following symlinks in any component.
pub(crate) fn read_project_attachment(
    project: &Path,
    relative: &Path,
    limit: u64,
) -> Result<Vec<u8>, String> {
    if !relative.to_str().is_some_and(public_relative_path) {
        return Err("Attachment path must be a visible project-relative file".into());
    }
    read_bounded_project_file(project, relative, limit)
}

/// The selected project is already canonical. Walk it without following links
/// so replacing any component after project selection cannot redirect the read.
pub(crate) fn read_bounded_project_file(
    project: &Path,
    relative: &Path,
    limit: u64,
) -> Result<Vec<u8>, String> {
    read_bounded_project_file_inner(project, relative, limit).map_err(|e| e.to_string())
}

pub(crate) fn open_project_regular_file(project: &Path, relative: &Path) -> io::Result<File> {
    let (parent, name) = open_project_file_parent(project, relative)?;
    open_regular_file(&parent, name, OpenOptions::new().read(true))
}

pub(crate) fn open_project_file_parent<'a>(
    project: &Path,
    relative: &'a Path,
) -> io::Result<(Dir, &'a OsStr)> {
    if relative.as_os_str().is_empty()
        || relative
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(io::Error::other("Path must be project-relative"));
    }
    let root = open_absolute_directory(project)?;
    open_file_parent(&root, relative, false)
}

#[cfg(target_os = "macos")]
pub(crate) fn read_bounded_file_at(dir: &Dir, name: &OsStr, limit: u64) -> io::Result<Vec<u8>> {
    read_bounded_file(
        open_regular_file(dir, name, OpenOptions::new().read(true))?,
        limit,
    )
}

fn read_bounded_project_file_inner(
    project: &Path,
    relative: &Path,
    limit: u64,
) -> io::Result<Vec<u8>> {
    read_bounded_file(open_project_regular_file(project, relative)?, limit)
}

fn read_bounded_file(file: File, limit: u64) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::Error::other(format!(
            "File exceeds the {limit}-byte limit"
        )));
    }
    Ok(bytes)
}

fn copy_file_relative(
    source: (&Dir, &Path),
    dest: (&Dir, &Path),
    create_parents: bool,
) -> io::Result<()> {
    let (source_dir, source_name) = open_file_parent(source.0, source.1, false)?;
    let mut input = open_regular_file(&source_dir, source_name, OpenOptions::new().read(true))?;
    let source_metadata = input.metadata()?;
    let (dest_dir, dest_name) = open_file_parent(dest.0, dest.1, create_parents)?;
    let mut output = open_regular_file(
        &dest_dir,
        dest_name,
        OpenOptions::new().write(true).create(true),
    )?;
    // Check the file type and identity before truncating the opened destination.
    let dest_metadata = output.metadata()?;
    if (dest_metadata.dev(), dest_metadata.ino()) == (source_metadata.dev(), source_metadata.ino())
    {
        return Ok(());
    }
    output.set_len(0)?;
    io::copy(&mut input, &mut output)?;
    output.set_permissions(source_metadata.permissions())
}

fn copy_project_file(project: &Path, source: &Path, dest: &Path) -> io::Result<()> {
    if source == dest {
        return Ok(());
    }

    let root = open_absolute_directory(project)?;
    let source = source.strip_prefix(project).map_err(io::Error::other)?;
    let dest = dest.strip_prefix(project).map_err(io::Error::other)?;
    copy_file_relative((&root, source), (&root, dest), true)
}

fn write_file_relative(
    root: &Dir,
    path: &Path,
    content: &[u8],
    create_parents: bool,
) -> io::Result<()> {
    let (parent, name) = open_file_parent(root, path, create_parents)?;
    let mut file = open_regular_file(&parent, name, OpenOptions::new().write(true).create(true))?;
    file.set_len(0)?;
    file.write_all(content)
}

pub(crate) fn write_project_file(project: &Path, path: &Path, content: &[u8]) -> io::Result<()> {
    let root = open_absolute_directory(project)?;
    let relative = path.strip_prefix(project).map_err(io::Error::other)?;
    write_file_relative(&root, relative, content, true)
}

pub(crate) fn write_attachment_bundle(
    project: &Path,
    id: &str,
    files: impl IntoIterator<Item = (String, Vec<u8>)>,
) -> io::Result<()> {
    let root = open_absolute_directory(project)?;
    let parent = open_relative_directory(&root, Path::new(".orchestratex/attachments"), true)?;
    parent.create_dir(id)?;
    let result = (|| {
        let bundle = parent.open_dir_nofollow(id)?;
        for (name, bytes) in files {
            let mut file = open_regular_file(
                &bundle,
                OsStr::new(&name),
                OpenOptions::new().write(true).create_new(true),
            )?;
            file.write_all(&bytes)?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = parent.remove_dir_all(id);
    }
    result
}

#[tauri::command]
pub async fn copy_file_to_path(
    state: tauri::State<'_, Mutex<ProjectState>>,
    source_path: String,
    dest_path: String,
) -> Result<(), String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    let project = open_project_path(&state)?;
    let project = PathBuf::from(project);
    let source = canonical_path_in_project(Path::new(&source_path), &project)?;
    let dest = canonical_path_in_project(Path::new(&dest_path), &project)?;
    tokio::task::spawn_blocking(move || copy_project_file(&project, &source, &dest))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

async fn save_dialog(
    app: AppHandle,
    title: &'static str,
    name: String,
    filter: &'static str,
    ext: &'static str,
) -> Result<Option<PathBuf>, String> {
    let selected = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title(title)
            .set_file_name(name)
            .add_filter(filter, &[ext])
            .blocking_save_file()
            .map(|path| path.into_path())
    })
    .await
    .map_err(|e| e.to_string())?
    .transpose()
    .map_err(|e| e.to_string())?;
    let Some(path) = selected else {
        return Ok(None);
    };
    let parent = dunce::canonicalize(path.parent().ok_or("Invalid export directory")?)
        .map_err(|e| e.to_string())?;
    let name = path.file_name().ok_or("Invalid export file name")?;
    let path = parent.join(name);
    match fs::symlink_metadata(&path).await {
        Ok(metadata) if !metadata.is_file() => {
            Err("Export destination must be a regular file".into())
        }
        Ok(_) => Ok(Some(path)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Some(path)),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn export_project_pdf(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    source_path: String,
) -> Result<bool, String> {
    let project = open_project_path(&state)?;
    let source = Path::new(&source_path);
    canonical_path_in_project(source, Path::new(&project))?;
    let name = source
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid PDF path")?;
    if !source
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
    {
        return Err("Select a PDF from the current project".into());
    }
    let Some(dest) = save_dialog(app, "Export PDF", name.into(), "PDF", "pdf").await? else {
        return Ok(false);
    };
    let _write_guard = PROJECT_WRITES.lock().await;
    if open_project_path(&state)? != project {
        return Err("The active project changed".into());
    }
    let project = PathBuf::from(project);
    let source = canonical_path_in_project(source, &project)?;
    if source == dest {
        return Ok(true);
    }
    tokio::task::spawn_blocking(move || {
        let root = open_absolute_directory(&project)?;
        let source = source.strip_prefix(&project).map_err(io::Error::other)?;
        let (volume, dest) = open_path_volume(&dest)?;
        copy_file_relative((&root, source), (&volume, dest), false)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn export_usage_csv(
    app: AppHandle,
    name: String,
    content: String,
) -> Result<bool, String> {
    if !matches!(
        Path::new(&name).components().collect::<Vec<_>>().as_slice(),
        [Component::Normal(_)]
    ) {
        return Err("Invalid CSV file name".into());
    }
    let Some(dest) = save_dialog(app, "Export usage CSV", name, "CSV", "csv").await? else {
        return Ok(false);
    };
    tokio::task::spawn_blocking(move || {
        let (volume, relative) = open_path_volume(&dest)?;
        write_file_relative(&volume, relative, content.as_bytes(), false)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn import_external_file(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    directory: Option<String>,
) -> Result<Vec<String>, String> {
    let project = open_project_path(&state)?;
    let dest_dir = Path::new(&project).join(directory.unwrap_or_default());
    canonical_path_in_project(&dest_dir, Path::new(&project))?;
    let selected = tokio::task::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("Import files into project")
            .blocking_pick_files()
    })
    .await
    .map_err(|e| e.to_string())?
    .unwrap_or_default();

    let _write_guard = PROJECT_WRITES.lock().await;
    if open_project_path(&state)? != project {
        return Err("The active project changed".into());
    }
    if selected.is_empty() {
        return Ok(Vec::new());
    }
    tokio::task::spawn_blocking(move || {
        let project = Path::new(&project);
        let root = open_absolute_directory(project).map_err(|e| e.to_string())?;
        let mut imported = Vec::new();
        for source in selected {
            let source = source.into_path().map_err(|e| e.to_string())?;
            let name = source.file_name().ok_or("Invalid source file name")?;
            let dest = dest_dir.join(name);
            let canonical_dest = canonical_path_in_project(&dest, project)?;
            let canonical_source = dunce::canonicalize(&source).map_err(|e| e.to_string())?;
            if canonical_source != canonical_dest {
                let (volume, source) =
                    open_path_volume(&canonical_source).map_err(|e| e.to_string())?;
                let relative = canonical_dest
                    .strip_prefix(project)
                    .map_err(|e| e.to_string())?;
                copy_file_relative((&volume, source), (&root, relative), true)
                    .map_err(|e| e.to_string())?;
            }
            let relative = canonical_dest
                .strip_prefix(project)
                .map_err(|e| e.to_string())?;
            imported.push(relative.to_string_lossy().replace('\\', "/"));
        }
        Ok(imported)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn reveal_project_item(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<(), String> {
    let path = canonical_project_path(Path::new(&path), &open_project_path(&state)?)?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn open_project_terminal(
    app: AppHandle,
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<(), String> {
    let path = canonical_project_path(Path::new(&path), &open_project_path(&state)?)?;
    if !path.is_dir() {
        return Err("Select a project directory".into());
    }
    #[cfg(target_os = "macos")]
    return app
        .opener()
        .open_path(path.to_string_lossy(), Some("Terminal"))
        .map_err(|e| e.to_string());

    #[cfg(target_os = "windows")]
    {
        let _ = app;
        if tokio::process::Command::new("wt.exe")
            .arg("-d")
            .arg(&path)
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
        tokio::process::Command::new("cmd.exe")
            .current_dir(&path)
            .creation_flags(0x00000010) // CREATE_NEW_CONSOLE
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        // The Debian alternative first, then the defaults of common desktops.
        for program in [
            "x-terminal-emulator",
            "ptyxis",
            "kgx",
            "gnome-terminal",
            "konsole",
            "xfce4-terminal",
            "tilix",
            "alacritty",
            "kitty",
            "wezterm",
            "foot",
            "xterm",
        ] {
            if tokio::process::Command::new(program)
                .current_dir(&path)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("Could not find a terminal application".into())
    }
}

#[tauri::command]
pub async fn write_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
    content: String,
    encoding: Option<String>,
    expected_content: Option<String>,
) -> Result<(), String> {
    ensure_utf8_encoding(encoding.as_deref())?;
    let _write_guard = PROJECT_WRITES.lock().await;
    let project_path = open_project_path(&state)?;
    let path = canonical_project_path(Path::new(&path), &project_path)?
        .to_string_lossy()
        .into_owned();
    if let Some(expected) = expected_content {
        let current = fs::read_to_string(&path).await.map_err(|e| e.to_string())?;
        if current != expected {
            return Err("The file has changed since this edit was recorded".to_string());
        }
    }
    write_utf8_file(&path, &content).await
}

#[tauri::command]
pub async fn create_latex_project(app: AppHandle) -> Result<Option<String>, String> {
    let Some(root) = choose_project_folder(&app, "Choose a folder for the project", None).await?
    else {
        return Ok(None);
    };
    let _write_guard = PROJECT_WRITES.lock().await;
    validate_project_root(&app, &root).await?;
    let main_file = root.join("main.tex");
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&main_file)
        .await
        .map_err(|e| format!("Could not create main.tex: {e}"))?;
    let template = b"\\documentclass{article}\n\n\\begin{document}\n\n\\end{document}\n";
    let written = async {
        file.write_all(template).await?;
        file.flush().await
    }
    .await;
    if let Err(error) = written {
        drop(file);
        let _ = fs::remove_file(&main_file).await;
        return Err(error.to_string());
    }
    if let Err(error) = remember_project(&app, &root).await {
        drop(file);
        let _ = fs::remove_file(main_file).await;
        return Err(error);
    }
    Ok(Some(root.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn create_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
    encoding: Option<String>,
) -> Result<(), String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    create_file_inner(&open_project_path(&state)?, &path, encoding).await
}

async fn create_file_inner(
    project_path: &str,
    path: &str,
    encoding: Option<String>,
) -> Result<(), String> {
    ensure_utf8_encoding(encoding.as_deref())?;
    let canonical = canonical_project_path(Path::new(path), project_path)?;

    if let Some(parent) = canonical.parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }

    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(canonical)
        .await
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => format!("File already exists: {path}"),
            _ => e.to_string(),
        })
}

async fn duplicate_file_inner(project_path: &str, path: &str) -> Result<String, String> {
    let project_path = project_path.to_owned();
    let path = PathBuf::from(path);
    tokio::task::spawn_blocking(move || {
        if path.components().any(|part| part == Component::ParentDir) {
            return Err("Invalid project path".into());
        }
        let project = Path::new(&project_path);
        let source = project.join(path);
        let parent =
            canonical_path_in_project(source.parent().ok_or("Invalid parent directory")?, project)?;
        let tree = open_absolute_directory(project).map_err(|e| e.to_string())?;
        let relative = parent.strip_prefix(project).map_err(|e| e.to_string())?;
        let directory =
            open_relative_directory(&tree, relative, false).map_err(|e| e.to_string())?;
        let source_name = source.file_name().ok_or("Invalid file name")?;
        let mut input = open_regular_file(&directory, source_name, OpenOptions::new().read(true))
            .map_err(|e| format!("Could not read source file: {e}"))?;

        let mut name = source
            .file_stem()
            .ok_or("Invalid file name")?
            .to_os_string();
        name.push(" copy");
        if let Some(extension) = source.extension() {
            name.push(".");
            name.push(extension);
        }
        let mut output = open_regular_file(
            &directory,
            &name,
            OpenOptions::new().write(true).create_new(true),
        )
        .map_err(|e| match e.kind() {
            ErrorKind::AlreadyExists => format!("{} already exists", name.to_string_lossy()),
            _ => format!("Could not create duplicate: {e}"),
        })?;
        if let Err(error) = io::copy(&mut input, &mut output).and_then(|_| output.flush()) {
            drop(output);
            let _ = directory.remove_file(&name);
            return Err(format!("Could not write duplicate: {error}"));
        }
        Ok(relative
            .join(name)
            .components()
            .map(|component| component.as_os_str().to_string_lossy())
            .collect::<Vec<_>>()
            .join("/"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn duplicate_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<String, String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    duplicate_file_inner(&open_project_path(&state)?, &path).await
}

#[tauri::command]
pub async fn create_directory(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<(), String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    let path = canonical_project_path(Path::new(&path), &open_project_path(&state)?)?;
    if path.exists() {
        return Err(format!("Directory already exists: {}", path.display()));
    }

    fs::create_dir_all(&path).await.map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameReferenceUpdate {
    pub path: String,
    pub before: String,
    pub after: String,
}

struct PreparedReferenceUpdate {
    target_path: PathBuf,
    before: String,
    after: String,
}

async fn rollback_rename_transaction(
    old_path: &str,
    new_path: &str,
    applied: &[PreparedReferenceUpdate],
) -> Vec<String> {
    let mut rollback_errors = Vec::new();

    for update in applied.iter().rev() {
        let target_str = update.target_path.to_string_lossy().to_string();
        match fs::read_to_string(&update.target_path).await {
            Ok(current) if current == update.after => {
                if let Err(err) = write_utf8_file(&target_str, &update.before).await {
                    rollback_errors.push(format!("Failed to restore {}: {}", target_str, err));
                }
            }
            Ok(_) => {
                rollback_errors.push(format!(
                    "Skipped rollback for {}: file changed after rename",
                    target_str
                ));
            }
            Err(err) => {
                rollback_errors.push(format!(
                    "Failed to read {} during rollback: {}",
                    target_str, err
                ));
            }
        }
    }

    if fs::try_exists(new_path).await.unwrap_or(false) {
        let old_target = dunce::canonicalize(old_path);
        let new_target = dunce::canonicalize(new_path);
        if old_target.is_ok() && old_target.ok() != new_target.ok() {
            rollback_errors.push(format!("Original path was recreated: {old_path}"));
            return rollback_errors;
        }
        if let Err(err) = fs::rename(new_path, old_path).await {
            rollback_errors.push(format!(
                "Failed to restore rename {} -> {}: {}",
                new_path, old_path, err
            ));
        }
    }

    rollback_errors
}

async fn rename_path_inner(
    project_path: &str,
    old_path: String,
    new_path: String,
    reference_updates: Option<Vec<RenameReferenceUpdate>>,
) -> Result<(), String> {
    let old_path = project_entry(&old_path, project_path)?
        .to_string_lossy()
        .into_owned();
    let new_path = project_entry(&new_path, project_path)?
        .to_string_lossy()
        .into_owned();
    let canonical_old = canonical_project_path(Path::new(&old_path), project_path)?;
    validate_path_within_project(&new_path, project_path)?;
    let updates = reference_updates.unwrap_or_default();

    let old_path_obj = Path::new(&old_path);
    let old_is_dir = fs::metadata(old_path_obj)
        .await
        .map_err(|e| format!("Invalid source path {old_path}: {e}"))?
        .is_dir();
    let new_path_obj = Path::new(&new_path);
    if fs::symlink_metadata(new_path_obj).await.is_ok() {
        let is_same_file = dunce::canonicalize(new_path_obj).ok().as_ref() == Some(&canonical_old);
        if !is_same_file {
            return Err(format!("Path already exists: {}", new_path));
        }
        if old_path == new_path {
            return Ok(());
        }
    }

    let mut seen_paths = std::collections::HashSet::new();
    let mut prepared_updates = Vec::with_capacity(updates.len());

    for update in updates {
        let canonical_update = canonical_project_path(Path::new(&update.path), project_path)?;
        if !seen_paths.insert(canonical_update.clone()) {
            return Err(format!("Duplicate reference update path: {}", update.path));
        }

        let current = fs::read_to_string(&canonical_update)
            .await
            .map_err(|e| format!("Failed to read {}: {}", update.path, e))?;
        if current != update.before {
            return Err(format!(
                "Stale reference update for {}: file has changed",
                update.path
            ));
        }

        let target_path = if !old_is_dir && canonical_update == canonical_old {
            PathBuf::from(&new_path)
        } else if old_is_dir && canonical_update.starts_with(&canonical_old) {
            let rel = canonical_update
                .strip_prefix(&canonical_old)
                .map_err(|e| format!("Failed to relocate {}: {}", update.path, e))?;
            Path::new(&new_path).join(rel)
        } else {
            canonical_update
        };

        prepared_updates.push(PreparedReferenceUpdate {
            target_path,
            before: update.before,
            after: update.after,
        });
    }

    fs::rename(&old_path, &new_path)
        .await
        .map_err(|e| e.to_string())?;

    let mut applied = Vec::with_capacity(prepared_updates.len());
    for update in prepared_updates {
        let target_str = update.target_path.to_string_lossy().to_string();
        if let Err(err) = write_utf8_file(&target_str, &update.after).await {
            let rollback_errors = rollback_rename_transaction(&old_path, &new_path, &applied).await;
            if rollback_errors.is_empty() {
                return Err(format!(
                    "Failed to update reference {}: {} (rolled back)",
                    target_str, err
                ));
            }
            return Err(format!(
                "Failed to update reference {}: {}; rollback errors: {}",
                target_str,
                err,
                rollback_errors.join("; ")
            ));
        }
        applied.push(update);
    }

    Ok(())
}

#[tauri::command]
pub async fn rename_path(
    state: tauri::State<'_, Mutex<ProjectState>>,
    old_path: String,
    new_path: String,
    reference_updates: Option<Vec<RenameReferenceUpdate>>,
) -> Result<(), String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    rename_path_inner(
        &open_project_path(&state)?,
        old_path,
        new_path,
        reference_updates,
    )
    .await
}

#[tauri::command]
pub async fn delete_path(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<(), String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    delete_path_inner(&open_project_path(&state)?, &path).await
}

fn project_entry(path: &str, project_path: &str) -> Result<PathBuf, String> {
    let entry = Path::new(path);
    let parent = entry.parent().ok_or("Cannot modify the project root")?;
    let parent = canonical_project_path(parent, project_path)?;
    let name = Path::new(entry.file_name().ok_or("Invalid entry name")?);
    reject_git_metadata(name)?;
    Ok(parent.join(name))
}

pub(super) async fn delete_path_inner(project_path: &str, path: &str) -> Result<(), String> {
    let entry = project_entry(path, project_path)?;
    let metadata = fs::symlink_metadata(&entry)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("Path not found: {path}"),
            _ => e.to_string(),
        })?;

    #[cfg(windows)]
    {
        use std::os::windows::fs::FileTypeExt;
        if metadata.file_type().is_symlink_dir() {
            return fs::remove_dir(entry).await.map_err(|e| e.to_string());
        }
    }

    if metadata.is_dir() && !metadata.file_type().is_symlink() {
        fs::remove_dir_all(entry).await.map_err(|e| e.to_string())
    } else {
        fs::remove_file(entry).await.map_err(|e| e.to_string())
    }
}

#[tauri::command]
pub async fn get_file_tree(
    state: tauri::State<'_, Mutex<ProjectState>>,
    dir: String,
) -> Result<Vec<FileNode>, String> {
    get_file_tree_inner(&open_project_path(&state)?, dir).await
}

async fn get_file_tree_inner(project_path: &str, dir: String) -> Result<Vec<FileNode>, String> {
    let project_path = project_path.to_owned();
    tokio::task::spawn_blocking(move || {
        let path = canonical_project_path(Path::new(&dir), &project_path)?;
        if !path.is_dir() {
            return Err(format!("Directory not found: {dir}"));
        }
        Ok(build_file_tree(&path, ""))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn build_file_tree(dir: &Path, base_path: &str) -> Vec<FileNode> {
    let mut nodes = Vec::new();

    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return nodes,
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();

        if IGNORED_DIRS.contains(&name.as_str())
            || name.eq_ignore_ascii_case(".git")
            || name.starts_with(super::latex::live::BUILD_DIR_PREFIX)
        {
            continue;
        }

        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };

        let relative_path = if base_path.is_empty() {
            name.clone()
        } else {
            format!("{}/{}", base_path, name)
        };

        if file_type.is_dir() {
            let children = build_file_tree(&entry.path(), &relative_path);
            nodes.push(FileNode {
                name,
                path: relative_path,
                node_type: "directory".to_string(),
                children: Some(children),
            });
        } else if file_type.is_file() {
            nodes.push(FileNode {
                name,
                path: relative_path,
                node_type: "file".to_string(),
                children: None,
            });
        }
    }

    nodes.sort_by(|a, b| {
        if a.node_type != b.node_type {
            if a.node_type == "directory" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            }
        } else {
            a.name.cmp(&b.name)
        }
    });

    nodes
}

fn should_ignore_path(path: &Path) -> bool {
    for component in path.components() {
        let name = component.as_os_str().to_string_lossy();
        if IGNORED_DIRS.contains(&name.as_ref())
            || name.eq_ignore_ascii_case(".git")
            || name.starts_with(super::latex::live::BUILD_DIR_PREFIX)
        {
            return true;
        }
    }

    false
}

fn event_kind_to_string(kind: &EventKind) -> &'static str {
    match kind {
        EventKind::Create(_) => "create",
        EventKind::Modify(modify_kind) => {
            // Distinguish rename events from other modifications
            match modify_kind {
                ModifyKind::Name(rename_mode) => match rename_mode {
                    // Some platforms report rename-as-delete/create pairs.
                    RenameMode::From => "remove",
                    RenameMode::To => "create",
                    RenameMode::Both | RenameMode::Any | RenameMode::Other => "rename",
                },
                _ => "modify",
            }
        }
        EventKind::Remove(_) => "remove",
        EventKind::Access(_) => "access",
        EventKind::Other => "other",
        _ => "unknown",
    }
}

#[tauri::command]
pub fn watch_directory(
    app: AppHandle,
    state: tauri::State<'_, Mutex<WatcherState>>,
    project: tauri::State<'_, Mutex<ProjectState>>,
) -> Result<(), String> {
    let project = project.lock().map_err(|e| e.to_string())?;
    let path = project.project_path.as_deref().ok_or("No project open")?;
    let mut state_guard = state.lock().map_err(|e| e.to_string())?;
    let watch_path = Path::new(path);
    ensure_project_identity(watch_path)?;

    let last_events = state_guard.last_events.clone();
    let app_handle = app.clone();

    let base_path = watch_path.to_path_buf();

    let watcher = RecommendedWatcher::new(
        move |res: Result<notify::Event, notify::Error>| {
            if let Ok(event) = res {
                for event_path in &event.paths {
                    if should_ignore_path(event_path) {
                        continue;
                    }

                    let path_str = event_path.to_string_lossy().to_string();

                    {
                        let Ok(mut events) = last_events.lock() else {
                            continue;
                        };
                        let now = Instant::now();

                        // Clean up old entries when map grows too large (prevent memory leak)
                        if events.len() > 100 {
                            events.retain(|_, time| {
                                now.duration_since(*time) < Duration::from_secs(5)
                            });
                        }

                        if let Some(last) = events.get(&path_str) {
                            if now.duration_since(*last) < Duration::from_millis(DEBOUNCE_MS) {
                                continue;
                            }
                        }
                        events.insert(path_str.clone(), now);
                    }

                    let Ok(relative_path) = event_path.strip_prefix(&base_path) else {
                        continue;
                    };
                    let relative_path = relative_path.to_string_lossy().replace('\\', "/");

                    let change_event = FileChangeEvent {
                        path: relative_path,
                        kind: event_kind_to_string(&event.kind).to_string(),
                    };

                    app_handle
                        .emit_to("main", "file-changed", change_event)
                        .ok();
                }
            }
        },
        Config::default().with_follow_symlinks(false),
    )
    .map_err(|e| format!("Failed to create watcher: {}", e))?;

    let mut watcher = watcher;
    watcher
        .watch(watch_path, RecursiveMode::Recursive)
        .map_err(|e| format!("Failed to watch directory: {}", e))?;

    state_guard.watcher = Some(watcher);

    Ok(())
}

#[tauri::command]
pub fn stop_watch(state: tauri::State<'_, Mutex<WatcherState>>) -> Result<(), String> {
    let mut state_guard = state.lock().map_err(|e| e.to_string())?;
    state_guard.watcher = None;

    // Clear debounce cache to free memory
    if let Ok(mut events) = state_guard.last_events.lock() {
        events.clear();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn filesystem_commands_reject_git_metadata_paths() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let project = root.to_str().unwrap();
        let git = root.join(".git");
        fs::create_dir(&git).unwrap();
        fs::write(git.join("config"), "private").unwrap();
        assert!(canonical_project_path(&git.join("config"), project).is_err());
        assert!(canonical_project_path(&root.join(".GIT/new"), project).is_err());
        assert!(delete_path_inner(project, git.to_str().unwrap())
            .await
            .is_err());
        assert!(git.join("config").exists());
        assert!(build_file_tree(&root, "").is_empty());
        assert!(should_ignore_path(&root.join(".GIT/config")));
        assert!(canonical_project_path(&root.join(".gitignore"), project).is_ok());

        #[cfg(unix)]
        {
            let alias = root.join("alias");
            std::os::unix::fs::symlink(&git, &alias).unwrap();
            assert!(canonical_project_path(&alias.join("config"), project).is_err());
        }
    }

    use super::*;
    use notify::event::{CreateKind, RemoveKind};
    use notify::EventKind;
    use std::fs;
    use std::path::PathBuf;
    use tempfile::TempDir;

    #[test]
    fn review_source_paths_reject_secrets_and_non_source_files() {
        assert!(is_comment_source("chapters/Main.TEX"));
        for path in [
            ".env",
            ".git/config.tex",
            "a/.env.tex",
            "../out.tex",
            "C:/paper.tex",
            "notes.md",
            "/tmp/main.tex",
            "chapters//main.tex",
            "main.tex:secret",
        ] {
            assert!(!is_comment_source(path), "{path}");
        }
    }

    #[test]
    fn attachment_reader_rejects_unsafe_paths_and_large_files() {
        let root = TempDir::new().unwrap();
        let root_path = dunce::canonicalize(root.path()).unwrap();
        std::fs::write(root_path.join("ok.txt"), b"hello").unwrap();
        assert!(read_project_attachment(&root_path, Path::new(".git/config"), 128).is_err());
        assert_eq!(
            read_project_attachment(&root_path, Path::new("ok.txt"), 5).unwrap(),
            b"hello"
        );
        assert!(read_project_attachment(&root_path, Path::new("ok.txt"), 4).is_err());
        assert!(read_project_attachment(&root_path, Path::new("../ok.txt"), 10).is_err());
        assert!(read_project_attachment(&root_path, &root.path().join("ok.txt"), 10).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.path().join("ok.txt"), root.path().join("link"))
                .unwrap();
            assert!(read_project_attachment(&root_path, Path::new("link"), 10).is_err());
        }
    }

    #[test]
    fn test_validate_path_within_project_allows_file_within_project() {
        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path().join("project");
        fs::create_dir_all(&project).unwrap();
        let file_path = project.join("main.tex");
        fs::write(&file_path, "hello").unwrap();

        let result =
            validate_path_within_project(&file_path.to_string_lossy(), &project.to_string_lossy());
        assert!(result.is_ok());
    }

    #[test]
    fn test_validate_path_within_project_rejects_outside_project() {
        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path().join("project");
        let outside = temp_dir.path().join("outside.txt");
        fs::create_dir_all(&project).unwrap();
        fs::write(&outside, "nope").unwrap();

        let result =
            validate_path_within_project(&outside.to_string_lossy(), &project.to_string_lossy());
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_create_file_creates_utf8_file() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = temp_dir.path().join("sections/new/new.txt");

        create_file_inner(
            &temp_dir.path().to_string_lossy(),
            &file_path.to_string_lossy(),
            Some("utf-8".to_string()),
        )
        .await
        .unwrap();

        assert!(file_path.exists());
        let content = fs::read_to_string(file_path).unwrap();
        assert_eq!(content, "");
    }

    #[tokio::test]
    async fn test_create_file_rejects_non_utf8_encoding() {
        let temp_dir = TempDir::new().unwrap();
        let file_path = temp_dir.path().join("new.txt");

        let result = create_file_inner(
            &temp_dir.path().to_string_lossy(),
            &file_path.to_string_lossy(),
            Some("latin1".to_string()),
        )
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn project_file_commands_reject_paths_outside_the_root() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        let outside = temp.path().join("outside");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&outside).unwrap();
        let existing = outside.join("notes.txt");
        fs::write(&existing, "Outside").unwrap();
        let root = project.to_string_lossy();
        let outside_via_parent = project.join("../outside");
        let missing = outside_via_parent.join("nested/new.txt");

        assert!(create_file_inner(&root, &missing.to_string_lossy(), None)
            .await
            .is_err());
        assert!(!outside.join("nested").exists());
        assert!(delete_path_inner(&root, &existing.to_string_lossy())
            .await
            .is_err());
        assert!(existing.exists());
        assert!(
            get_file_tree_inner(&root, outside_via_parent.to_string_lossy().into_owned())
                .await
                .is_err()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn project_file_commands_reject_symlinks_outside_the_root() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        fs::create_dir(&project).unwrap();
        let existing = temp.path().join("notes.txt");
        fs::write(&existing, "Outside").unwrap();
        let missing = temp.path().join("new.txt");
        let dangling = project.join("dangling");
        let outside_dir = project.join("outside");
        std::os::unix::fs::symlink(&missing, &dangling).unwrap();
        std::os::unix::fs::symlink(temp.path(), &outside_dir).unwrap();
        let root = project.to_string_lossy();

        assert!(create_file_inner(&root, &dangling.to_string_lossy(), None)
            .await
            .is_err());
        assert!(!missing.exists());
        assert!(
            delete_path_inner(&root, &outside_dir.join("notes.txt").to_string_lossy())
                .await
                .is_err()
        );
        assert!(existing.exists());
        assert!(
            get_file_tree_inner(&root, outside_dir.to_string_lossy().into_owned())
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn test_duplicate_file_preserves_bytes_and_extension() {
        let project = TempDir::new().unwrap();
        let sections = project.path().join("sections");
        fs::create_dir(&sections).unwrap();
        let bytes = [0, 255, 20];
        fs::write(sections.join("plot.v2.pdf"), bytes).unwrap();
        fs::write(project.path().join("README"), "Notes").unwrap();
        let canonical = dunce::canonicalize(project.path()).unwrap();
        let root = canonical.to_string_lossy();

        let duplicate = duplicate_file_inner(&root, "sections/plot.v2.pdf")
            .await
            .unwrap();
        assert_eq!(duplicate, "sections/plot.v2 copy.pdf");
        assert_eq!(fs::read(project.path().join(duplicate)).unwrap(), bytes);

        let source = project.path().join("README");
        let duplicate = duplicate_file_inner(&root, &source.to_string_lossy())
            .await
            .unwrap();
        assert_eq!(duplicate, "README copy");
        assert_eq!(
            fs::read_to_string(project.path().join(duplicate)).unwrap(),
            "Notes"
        );
    }

    #[tokio::test]
    async fn test_duplicate_file_rejects_collisions_and_paths_outside_project() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        fs::create_dir_all(project.join("sections")).unwrap();
        fs::write(project.join("draft.tex"), "Draft").unwrap();
        fs::write(project.join("draft copy.tex"), "Existing copy").unwrap();
        fs::write(temp.path().join("outside.tex"), "Outside").unwrap();
        let canonical = dunce::canonicalize(&project).unwrap();
        let root = canonical.to_string_lossy();

        assert!(duplicate_file_inner(&root, "draft.tex").await.is_err());
        assert_eq!(
            fs::read_to_string(project.join("draft copy.tex")).unwrap(),
            "Existing copy"
        );
        assert!(duplicate_file_inner(&root, "sections").await.is_err());
        assert!(duplicate_file_inner(&root, "../outside.tex").await.is_err());
        assert!(!temp.path().join("outside copy.tex").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_duplicate_file_rejects_symlink_escapes() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        fs::create_dir(&project).unwrap();
        let outside = temp.path().join("outside.tex");
        fs::write(&outside, "Outside").unwrap();
        std::os::unix::fs::symlink(&outside, project.join("link.tex")).unwrap();
        std::os::unix::fs::symlink(temp.path(), project.join("parent")).unwrap();
        let canonical = dunce::canonicalize(&project).unwrap();
        let root = canonical.to_string_lossy();

        assert!(duplicate_file_inner(&root, "link.tex").await.is_err());
        assert!(duplicate_file_inner(&root, "parent/outside.tex")
            .await
            .is_err());
        assert!(!temp.path().join("outside copy.tex").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn delete_unlinks_entries_without_following_their_targets() {
        let temp = TempDir::new().unwrap();
        let project = temp.path().join("project");
        let outside = temp.path().join("outside");
        fs::create_dir(&project).unwrap();
        fs::create_dir(&outside).unwrap();
        let link = project.join("outside-link");
        let dangling = project.join("dangling-link");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        std::os::unix::fs::symlink(outside.join("missing"), &dangling).unwrap();
        let root = project.to_str().unwrap();

        assert!(delete_path_inner(root, root).await.is_err());
        delete_path_inner(root, link.to_str().unwrap())
            .await
            .unwrap();
        delete_path_inner(root, dangling.to_str().unwrap())
            .await
            .unwrap();

        assert!(project.is_dir());
        assert!(outside.is_dir());
        assert!(fs::symlink_metadata(link).is_err());
        assert!(fs::symlink_metadata(dangling).is_err());
    }

    #[tokio::test]
    async fn test_rename_and_delete_path_for_file() {
        let temp_dir = TempDir::new().unwrap();
        let old_path = temp_dir.path().join("draft.tex");
        let new_path = temp_dir.path().join("renamed.tex");
        fs::write(&old_path, "content").unwrap();

        rename_path_inner(
            &temp_dir.path().to_string_lossy(),
            old_path.to_string_lossy().to_string(),
            new_path.to_string_lossy().to_string(),
            None,
        )
        .await
        .unwrap();

        assert!(!old_path.exists());
        assert!(new_path.exists());

        delete_path_inner(
            &temp_dir.path().to_string_lossy(),
            &new_path.to_string_lossy(),
        )
        .await
        .unwrap();
        assert!(!new_path.exists());
    }

    #[test]
    fn test_event_kind_to_string_handles_rename_modes() {
        assert_eq!(
            event_kind_to_string(&EventKind::Modify(ModifyKind::Name(RenameMode::From))),
            "remove"
        );
        assert_eq!(
            event_kind_to_string(&EventKind::Modify(ModifyKind::Name(RenameMode::To))),
            "create"
        );
        assert_eq!(
            event_kind_to_string(&EventKind::Modify(ModifyKind::Name(RenameMode::Both))),
            "rename"
        );
        assert_eq!(
            event_kind_to_string(&EventKind::Create(CreateKind::Any)),
            "create"
        );
        assert_eq!(
            event_kind_to_string(&EventKind::Remove(RemoveKind::Any)),
            "remove"
        );
    }

    #[test]
    fn test_should_ignore_path_matches_ignored_directories() {
        let ignored = PathBuf::from("/tmp/project/node_modules/pkg/index.js");
        let normal = PathBuf::from("/tmp/project/src/main.tex");

        assert!(should_ignore_path(&ignored));
        assert!(!should_ignore_path(&normal));
    }

    #[tokio::test]
    async fn test_get_file_tree_returns_files_and_directories() {
        let temp_dir = TempDir::new().unwrap();

        fs::write(temp_dir.path().join("file1.tex"), "").unwrap();
        fs::write(temp_dir.path().join("file2.txt"), "").unwrap();
        fs::create_dir(temp_dir.path().join("subdir")).unwrap();
        fs::write(temp_dir.path().join("subdir/nested.tex"), "").unwrap();

        let root = temp_dir.path().to_string_lossy();
        let tree = get_file_tree_inner(&root, root.to_string()).await.unwrap();

        assert!(!tree.is_empty());

        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"file1.tex"));
        assert!(names.contains(&"file2.txt"));
        assert!(names.contains(&"subdir"));
    }

    #[tokio::test]
    async fn test_get_file_tree_shows_dotfiles() {
        let temp_dir = TempDir::new().unwrap();

        fs::write(temp_dir.path().join(".gitignore"), "").unwrap();
        fs::write(temp_dir.path().join("visible.tex"), "").unwrap();

        let root = temp_dir.path().to_string_lossy();
        let tree = get_file_tree_inner(&root, root.to_string()).await.unwrap();

        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&".gitignore"));
        assert!(names.contains(&"visible.tex"));
    }

    #[tokio::test]
    async fn test_get_file_tree_shows_all_files() {
        let temp_dir = TempDir::new().unwrap();

        fs::write(temp_dir.path().join("main.tex"), "").unwrap();
        fs::write(temp_dir.path().join("main.aux"), "").unwrap();
        fs::write(temp_dir.path().join("main.log"), "").unwrap();
        fs::write(temp_dir.path().join("main.synctex.gz"), "").unwrap();

        let root = temp_dir.path().to_string_lossy();
        let tree = get_file_tree_inner(&root, root.to_string()).await.unwrap();

        let names: Vec<&str> = tree.iter().map(|n| n.name.as_str()).collect();
        assert!(names.contains(&"main.tex"));
        assert!(names.contains(&"main.aux"));
        assert!(names.contains(&"main.log"));
        assert!(names.contains(&"main.synctex.gz"));
    }

    #[tokio::test]
    async fn test_get_file_tree_returns_error_for_nonexistent_dir() {
        let project = TempDir::new().unwrap();
        let result = get_file_tree_inner(
            &project.path().to_string_lossy(),
            project
                .path()
                .join("missing")
                .to_string_lossy()
                .into_owned(),
        )
        .await;
        assert!(result.is_err());
    }

    #[test]
    fn project_copy_creates_directories_and_overwrites_files() {
        let temp = TempDir::new().unwrap();
        let project = dunce::canonicalize(temp.path()).unwrap();
        let source = project.join("source.tex");
        let dest = project.join("chapters/draft/copy.tex");
        fs::write(&source, "first version").unwrap();

        copy_project_file(&project, &source, &dest).unwrap();
        assert_eq!(fs::read_to_string(&dest).unwrap(), "first version");

        fs::write(&source, "new").unwrap();
        copy_project_file(&project, &source, &dest).unwrap();
        assert_eq!(fs::read_to_string(&dest).unwrap(), "new");
    }

    #[cfg(unix)]
    #[test]
    fn project_copy_rejects_links_swapped_in_after_validation() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        let outside = root.join("outside");
        let source = project.join("source.tex");
        let dest_dir = project.join("chapters");
        let dest = dest_dir.join("copy.tex");
        fs::create_dir_all(&dest_dir).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(&source, "project").unwrap();
        let outside_file = outside.join("copy.tex");
        fs::write(&outside_file, "outside").unwrap();

        let validated_source = canonical_project_path(&source, project.to_str().unwrap()).unwrap();
        let validated_dest = canonical_project_path(&dest, project.to_str().unwrap()).unwrap();

        fs::remove_file(&source).unwrap();
        symlink(&outside_file, &source).unwrap();
        assert!(copy_project_file(&project, &validated_source, &validated_dest).is_err());
        assert!(!dest.exists());

        fs::remove_file(&source).unwrap();
        fs::write(&source, "project").unwrap();
        fs::remove_dir(&dest_dir).unwrap();
        symlink(&outside, &dest_dir).unwrap();
        assert!(copy_project_file(&project, &validated_source, &validated_dest).is_err());
        assert_eq!(fs::read_to_string(outside_file).unwrap(), "outside");
    }

    #[cfg(unix)]
    #[test]
    fn project_write_rejects_links_swapped_in_after_validation() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        let outside = root.join("outside");
        let parent = project.join("sections");
        let file = parent.join("draft.tex");
        let outside_file = outside.join("draft.tex");
        fs::create_dir_all(&parent).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(&outside_file, "outside").unwrap();
        let validated = canonical_project_path(&file, project.to_str().unwrap()).unwrap();

        symlink(&outside_file, &file).unwrap();
        assert!(write_project_file(&project, &validated, b"project").is_err());
        fs::remove_file(&file).unwrap();
        fs::remove_dir(&parent).unwrap();
        symlink(&outside, &parent).unwrap();
        assert!(write_project_file(&project, &validated, b"project").is_err());
        assert_eq!(fs::read_to_string(outside_file).unwrap(), "outside");

        fs::rename(&project, root.join("original_project")).unwrap();
        symlink(&outside, &project).unwrap();
        assert!(canonical_path_in_project(&file, &project).is_err());
        assert!(write_project_file(&project, &validated, b"project").is_err());
        assert!(!outside.join("sections").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn symlinked_project_root_supports_write_copy_and_duplicate() {
        use std::os::unix::fs::symlink;

        let temp = TempDir::new().unwrap();
        let real_project = temp.path().join("real_project");
        let outside = temp.path().join("outside");
        let link_project = temp.path().join("link_project");
        fs::create_dir_all(real_project.join("sections")).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.tex"), "secret").unwrap();
        symlink(&real_project, &link_project).unwrap();
        symlink(outside.join("secret.tex"), real_project.join("escape.tex")).unwrap();

        let link_root_str = link_project.to_string_lossy().into_owned();
        let target = link_project.join("sections/draft.tex");
        let canonical_root = dunce::canonicalize(&link_project).unwrap();
        let validated = canonical_path_in_project(&target, &canonical_root).unwrap();

        write_project_file(&canonical_root, &validated, b"draft content").unwrap();
        assert_eq!(
            fs::read_to_string(real_project.join("sections/draft.tex")).unwrap(),
            "draft content"
        );

        let copied = link_project.join("sections/copied.tex");
        let validated_copy = canonical_project_path(&copied, &link_root_str).unwrap();
        copy_project_file(&canonical_root, &validated, &validated_copy).unwrap();
        assert_eq!(
            fs::read_to_string(real_project.join("sections/copied.tex")).unwrap(),
            "draft content"
        );

        let duplicate =
            duplicate_file_inner(canonical_root.to_str().unwrap(), "sections/draft.tex")
                .await
                .unwrap();
        assert_eq!(duplicate, "sections/draft copy.tex");
        assert_eq!(
            fs::read_to_string(real_project.join("sections/draft copy.tex")).unwrap(),
            "draft content"
        );

        assert!(
            duplicate_file_inner(canonical_root.to_str().unwrap(), "escape.tex")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn test_rename_path_directory_relocates_nested_reference_updates() {
        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path();
        let old_dir = project.join("sections");
        let new_dir = project.join("chapters");
        fs::create_dir(&old_dir).unwrap();

        let nested_file = old_dir.join("intro.tex");
        let main_file = project.join("main.tex");
        fs::write(&nested_file, "\\input{sections/sub}\n").unwrap();
        fs::write(&main_file, "\\input{sections/intro}\n").unwrap();
        // Windows std canonicalization uses a verbatim prefix, unlike the project paths.
        let nested_update_path = fs::canonicalize(&nested_file).unwrap();

        rename_path_inner(
            &project.to_string_lossy(),
            old_dir.to_string_lossy().to_string(),
            new_dir.to_string_lossy().to_string(),
            Some(vec![
                RenameReferenceUpdate {
                    path: main_file.to_string_lossy().to_string(),
                    before: "\\input{sections/intro}\n".to_string(),
                    after: "\\input{chapters/intro}\n".to_string(),
                },
                RenameReferenceUpdate {
                    path: nested_update_path.to_string_lossy().to_string(),
                    before: "\\input{sections/sub}\n".to_string(),
                    after: "\\input{chapters/sub}\n".to_string(),
                },
            ]),
        )
        .await
        .unwrap();

        assert!(!old_dir.exists());
        assert!(new_dir.exists());
        assert_eq!(
            fs::read_to_string(&main_file).unwrap(),
            "\\input{chapters/intro}\n"
        );
        assert_eq!(
            fs::read_to_string(new_dir.join("intro.tex")).unwrap(),
            "\\input{chapters/sub}\n"
        );
    }

    #[tokio::test]
    async fn test_rename_path_relocates_self_referencing_file_update() {
        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path();
        let old_file = project.join("intro.tex");
        let new_file = project.join("overview.tex");
        fs::write(&old_file, "\\input{intro}\n").unwrap();

        rename_path_inner(
            &project.to_string_lossy(),
            old_file.to_string_lossy().to_string(),
            new_file.to_string_lossy().to_string(),
            Some(vec![RenameReferenceUpdate {
                path: old_file.to_string_lossy().to_string(),
                before: "\\input{intro}\n".to_string(),
                after: "\\input{overview}\n".to_string(),
            }]),
        )
        .await
        .unwrap();

        assert!(!old_file.exists());
        assert!(new_file.exists());
        assert_eq!(
            fs::read_to_string(&new_file).unwrap(),
            "\\input{overview}\n"
        );
    }

    #[tokio::test]
    async fn test_rename_path_allows_case_only_rename() {
        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path();
        let old_file = project.join("case_test.tex");
        let new_file = project.join("Case_Test.tex");
        fs::write(&old_file, "hello").unwrap();

        rename_path_inner(
            &project.to_string_lossy(),
            old_file.to_string_lossy().to_string(),
            new_file.to_string_lossy().to_string(),
            None,
        )
        .await
        .unwrap();

        assert!(new_file.exists());
        assert_eq!(fs::read_to_string(&new_file).unwrap(), "hello");
    }

    #[tokio::test]
    async fn test_rename_path_rejects_stale_reference_update() {
        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path();
        let old_file = project.join("intro.tex");
        let new_file = project.join("overview.tex");
        let main_file = project.join("main.tex");
        fs::write(&old_file, "intro").unwrap();
        fs::write(&main_file, "\\input{intro}\n% edited\n").unwrap();

        let result = rename_path_inner(
            &project.to_string_lossy(),
            old_file.to_string_lossy().to_string(),
            new_file.to_string_lossy().to_string(),
            Some(vec![RenameReferenceUpdate {
                path: main_file.to_string_lossy().to_string(),
                before: "\\input{intro}\n".to_string(),
                after: "\\input{overview}\n".to_string(),
            }]),
        )
        .await;

        assert!(result.is_err());
        assert!(old_file.exists());
        assert!(!new_file.exists());
        assert_eq!(
            fs::read_to_string(&main_file).unwrap(),
            "\\input{intro}\n% edited\n"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_rename_path_rolls_back_on_write_failure() {
        use std::os::unix::fs::PermissionsExt;

        let temp_dir = TempDir::new().unwrap();
        let project = temp_dir.path();
        let old_file = project.join("intro.tex");
        let new_file = project.join("overview.tex");
        let main_file = project.join("main.tex");
        let appendix_file = project.join("appendix.tex");

        fs::write(&old_file, "intro").unwrap();
        fs::write(&main_file, "\\input{intro}\n").unwrap();
        fs::write(&appendix_file, "\\input{intro}\n").unwrap();

        // Make appendix_file read-only so the second reference write fails after
        // old_file -> new_file and main_file have already been written.
        let mut perms = fs::metadata(&appendix_file).unwrap().permissions();
        perms.set_mode(0o444);
        fs::set_permissions(&appendix_file, perms).unwrap();

        let result = rename_path_inner(
            &project.to_string_lossy(),
            old_file.to_string_lossy().to_string(),
            new_file.to_string_lossy().to_string(),
            Some(vec![
                RenameReferenceUpdate {
                    path: main_file.to_string_lossy().to_string(),
                    before: "\\input{intro}\n".to_string(),
                    after: "\\input{overview}\n".to_string(),
                },
                RenameReferenceUpdate {
                    path: appendix_file.to_string_lossy().to_string(),
                    before: "\\input{intro}\n".to_string(),
                    after: "\\input{overview}\n".to_string(),
                },
            ]),
        )
        .await;

        let mut restore_perms = fs::metadata(&appendix_file).unwrap().permissions();
        restore_perms.set_mode(0o644);
        fs::set_permissions(&appendix_file, restore_perms).unwrap();

        assert!(result.is_err());
        assert!(result.unwrap_err().contains("rolled back"));
        assert!(old_file.exists());
        assert!(!new_file.exists());
        assert_eq!(fs::read_to_string(&main_file).unwrap(), "\\input{intro}\n");
        assert_eq!(
            fs::read_to_string(&appendix_file).unwrap(),
            "\\input{intro}\n"
        );
    }
}
