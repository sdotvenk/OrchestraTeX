use notify::{
    event::{ModifyKind, RenameMode},
    Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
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
    watched_path: Option<String>,
    last_events: Arc<Mutex<HashMap<String, Instant>>>,
}

impl Default for WatcherState {
    fn default() -> Self {
        Self {
            watcher: None,
            watched_path: None,
            last_events: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

#[derive(Default)]
pub struct ProjectState {
    pub project_path: Option<String>,
}

pub(crate) fn validate_path_within_project(path: &str, project_path: &str) -> Result<(), String> {
    let canonical_project =
        std::fs::canonicalize(project_path).map_err(|e| format!("Invalid project path: {}", e))?;

    // A new file can have several missing parent directories. Resolve the
    // closest existing ancestor, rejecting dangling symlinks and any unresolved `..`.
    let mut ancestor = Path::new(path);
    let canonical_ancestor = loop {
        match std::fs::symlink_metadata(ancestor) {
            Ok(_) => {
                break std::fs::canonicalize(ancestor)
                    .map_err(|e| format!("Invalid target path: {e}"))?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                ancestor.file_name().ok_or("Invalid target path")?;
                ancestor = ancestor.parent().ok_or("Invalid parent directory")?;
            }
            Err(e) => return Err(format!("Invalid target path: {e}")),
        }
    };

    if !canonical_ancestor.starts_with(&canonical_project) {
        return Err("Access denied: path is outside project directory".to_string());
    }

    Ok(())
}

const IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".next",
    "dist",
    "build",
    "__pycache__",
    ".cache",
    "out",
];

const DEBOUNCE_MS: u64 = 100;
const DEFAULT_TEXT_ENCODING: &str = "utf-8";
static PROJECT_WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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

#[tauri::command]
pub async fn set_project_path(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<Vec<FileNode>, String> {
    let canonical = fs::canonicalize(&path)
        .await
        .map_err(|e| format!("Invalid project path: {e}"))?;

    if !canonical.is_dir() {
        return Err("Project path must be a directory".to_string());
    }

    let root = canonical.to_string_lossy().into_owned();
    let files = get_file_tree_inner(&root, root.clone()).await?;
    state.lock().map_err(|e| e.to_string())?.project_path = Some(root);
    Ok(files)
}

fn open_project_path(state: &Mutex<ProjectState>) -> Result<String, String> {
    state
        .lock()
        .map_err(|e| e.to_string())?
        .project_path
        .clone()
        .ok_or_else(|| "No project open".to_string())
}

#[tauri::command]
pub async fn read_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<String, String> {
    let project_path = {
        let state_guard = state.lock().map_err(|e| e.to_string())?;
        state_guard
            .project_path
            .clone()
            .ok_or_else(|| "No project open".to_string())?
    };

    validate_path_within_project(&path, &project_path)?;

    let metadata = fs::metadata(&path).await.map_err(|e| e.to_string())?;
    if metadata.is_dir() {
        return Err("Cannot read directory as file".to_string());
    }
    fs::read_to_string(&path).await.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn read_file_bytes(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let project_path = {
        let state_guard = state.lock().map_err(|e| e.to_string())?;
        state_guard
            .project_path
            .clone()
            .ok_or_else(|| "No project open".to_string())?
    };

    validate_path_within_project(&path, &project_path)?;

    let metadata = fs::metadata(&path).await.map_err(|e| e.to_string())?;
    if metadata.is_dir() {
        return Err("Cannot read directory as binary file".to_string());
    }

    let bytes = fs::read(&path).await.map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn copy_file_to_path(
    state: tauri::State<'_, Mutex<ProjectState>>,
    source_path: String,
    dest_path: String,
) -> Result<(), String> {
    let project_path = {
        let state_guard = state.lock().map_err(|e| e.to_string())?;
        state_guard
            .project_path
            .clone()
            .ok_or_else(|| "No project open".to_string())?
    };

    validate_path_within_project(&source_path, &project_path)?;

    if let Some(parent) = Path::new(&dest_path).parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent)
                .await
                .map_err(|e| e.to_string())?;
        }
    }

    fs::copy(&source_path, &dest_path)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn import_external_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    source_path: String,
    dest_relative_path: String,
) -> Result<String, String> {
    let project_path = {
        let state_guard = state.lock().map_err(|e| e.to_string())?;
        state_guard
            .project_path
            .clone()
            .ok_or_else(|| "No project open".to_string())?
    };

    let src = Path::new(&source_path);
    if !src.exists() || !src.is_file() {
        return Err(format!("Source file does not exist: {}", source_path));
    }

    let normalized_rel = dest_relative_path
        .trim()
        .replace('\\', "/")
        .trim_start_matches('/')
        .to_string();
    if normalized_rel.is_empty() {
        return Err("Destination path cannot be empty".to_string());
    }

    let rel_path = Path::new(&normalized_rel);
    for component in rel_path.components() {
        match component {
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err("Access denied: invalid relative destination path".to_string());
            }
            _ => {}
        }
    }

    let dest_full = Path::new(&project_path).join(rel_path);
    if let Some(parent) = dest_full.parent() {
        // Ensure any existing ancestor doesn't escape project_path via symlink before creating dirs
        let mut ancestor = parent.to_path_buf();
        while !ancestor.exists() {
            match ancestor.parent() {
                Some(p) => ancestor = p.to_path_buf(),
                None => break,
            }
        }
        let canonical_project = std::fs::canonicalize(&project_path)
            .map_err(|e| format!("Invalid project path: {}", e))?;
        let canonical_ancestor =
            std::fs::canonicalize(&ancestor).map_err(|e| format!("Invalid parent path: {}", e))?;
        if !canonical_ancestor.starts_with(&canonical_project) {
            return Err("Access denied: destination is outside project directory".to_string());
        }

        if !parent.exists() {
            fs::create_dir_all(parent)
                .await
                .map_err(|e| e.to_string())?;
        }
    }

    let dest_str = dest_full.to_string_lossy().to_string();
    validate_path_within_project(&dest_str, &project_path)?;

    fs::copy(src, &dest_full).await.map_err(|e| e.to_string())?;
    Ok(normalized_rel)
}

#[tauri::command]
pub async fn write_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
    content: String,
    encoding: Option<String>,
    expected_content: Option<String>,
) -> Result<(), String> {
    let project_path = {
        let state_guard = state.lock().map_err(|e| e.to_string())?;
        state_guard
            .project_path
            .clone()
            .ok_or_else(|| "No project open".to_string())?
    };

    validate_path_within_project(&path, &project_path)?;

    ensure_utf8_encoding(encoding.as_deref())?;
    let _write_guard = PROJECT_WRITES.lock().await;
    if let Some(expected) = expected_content {
        let current = fs::read_to_string(&path).await.map_err(|e| e.to_string())?;
        if current != expected {
            return Err("The file has changed since this edit was recorded".to_string());
        }
    }
    write_utf8_file(&path, &content).await
}

#[tauri::command]
pub async fn create_latex_project(directory: String) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;

    let root = fs::canonicalize(&directory)
        .await
        .map_err(|e| e.to_string())?;
    let main_file = root.join("main.tex");
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&main_file)
        .await
        .map_err(|e| format!("Could not create main.tex: {e}"))?;
    let template = b"\\documentclass{article}\n\n\\begin{document}\n\n\\end{document}\n";
    if let Err(error) = file.write_all(template).await {
        drop(file);
        let _ = fs::remove_file(&main_file).await;
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn create_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
    encoding: Option<String>,
) -> Result<(), String> {
    create_file_inner(&open_project_path(&state)?, &path, encoding).await
}

async fn create_file_inner(
    project_path: &str,
    path: &str,
    encoding: Option<String>,
) -> Result<(), String> {
    ensure_utf8_encoding(encoding.as_deref())?;
    validate_path_within_project(path, project_path)?;

    if let Some(parent) = Path::new(path).parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }

    validate_path_within_project(path, project_path)?;
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => format!("File already exists: {path}"),
            _ => e.to_string(),
        })
}

async fn duplicate_file_inner(project_path: &str, path: &str) -> Result<String, String> {
    let _write_guard = PROJECT_WRITES.lock().await;
    let root = fs::canonicalize(project_path)
        .await
        .map_err(|e| format!("Invalid project path: {e}"))?;
    let source = root.join(path);
    let parent = fs::canonicalize(source.parent().ok_or("Invalid parent directory")?)
        .await
        .map_err(|e| format!("Invalid parent directory: {e}"))?;
    if !parent.starts_with(&root) {
        return Err("Access denied: path is outside project directory".to_string());
    }
    let source = parent.join(source.file_name().ok_or("Invalid file name")?);
    let metadata = fs::symlink_metadata(&source)
        .await
        .map_err(|e| format!("Could not read source file: {e}"))?;
    if !metadata.is_file() {
        return Err("Only files can be duplicated".to_string());
    }
    let mut name = source
        .file_stem()
        .ok_or("Invalid file name")?
        .to_os_string();
    name.push(" copy");
    if let Some(extension) = source.extension() {
        name.push(".");
        name.push(extension);
    }
    let destination = parent.join(&name);
    let mut input = fs::File::open(&source).await.map_err(|e| e.to_string())?;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&destination)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AlreadyExists => {
                format!("{} already exists", name.to_string_lossy())
            }
            _ => format!("Could not create duplicate: {e}"),
        })?;
    let result = async {
        tokio::io::copy(&mut input, &mut output).await?;
        output.flush().await
    }
    .await;
    if let Err(error) = result {
        drop(output);
        let _ = fs::remove_file(&destination).await;
        return Err(format!("Could not write duplicate: {error}"));
    }
    Ok(destination
        .strip_prefix(root)
        .map_err(|e| e.to_string())?
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/"))
}

#[tauri::command]
pub async fn duplicate_file(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<String, String> {
    let project_path = state
        .lock()
        .map_err(|e| e.to_string())?
        .project_path
        .clone()
        .ok_or("No project open")?;
    duplicate_file_inner(&project_path, &path).await
}

#[tauri::command]
pub async fn create_directory(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<(), String> {
    validate_path_within_project(&path, &open_project_path(&state)?)?;
    // Check if directory already exists
    if Path::new(&path).exists() {
        return Err(format!("Directory already exists: {}", path));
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
        let old_target = fs::canonicalize(old_path).await;
        let new_target = fs::canonicalize(new_path).await;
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
    validate_path_within_project(&old_path, project_path)?;
    validate_path_within_project(&new_path, project_path)?;

    let updates = reference_updates.unwrap_or_default();
    for update in &updates {
        validate_path_within_project(&update.path, project_path)?;
    }

    let _write_guard = PROJECT_WRITES.lock().await;

    let old_path_obj = Path::new(&old_path);
    let old_is_dir = fs::metadata(old_path_obj)
        .await
        .map_err(|e| format!("Invalid source path {old_path}: {e}"))?
        .is_dir();
    let canonical_old = fs::canonicalize(old_path_obj)
        .await
        .map_err(|e| format!("Invalid source path {}: {}", old_path, e))?;

    let new_path_obj = Path::new(&new_path);
    if fs::symlink_metadata(new_path_obj).await.is_ok() {
        let is_same_file =
            fs::canonicalize(new_path_obj).await.ok().as_ref() == Some(&canonical_old);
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
        let canonical_update = fs::canonicalize(&update.path)
            .await
            .map_err(|e| format!("Invalid reference path {}: {}", update.path, e))?;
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
            PathBuf::from(&update.path)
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
    let project_path = {
        let state_guard = state.lock().map_err(|e| e.to_string())?;
        state_guard
            .project_path
            .clone()
            .ok_or_else(|| "No project open".to_string())?
    };

    rename_path_inner(&project_path, old_path, new_path, reference_updates).await
}

#[tauri::command]
pub async fn delete_path(
    state: tauri::State<'_, Mutex<ProjectState>>,
    path: String,
) -> Result<(), String> {
    delete_path_inner(&open_project_path(&state)?, &path).await
}

async fn delete_path_inner(project_path: &str, path: &str) -> Result<(), String> {
    validate_path_within_project(path, project_path)?;
    let metadata = fs::metadata(path)
        .await
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::NotFound => format!("Path not found: {path}"),
            _ => e.to_string(),
        })?;

    if metadata.is_dir() {
        fs::remove_dir_all(path).await.map_err(|e| e.to_string())
    } else {
        fs::remove_file(path).await.map_err(|e| e.to_string())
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
        validate_path_within_project(&dir, &project_path)?;
        let path = Path::new(&dir);
        if !path.is_dir() {
            return Err(format!("Directory not found: {dir}"));
        }
        Ok(build_file_tree(path, ""))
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

        if IGNORED_DIRS.contains(&name.as_str()) {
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
        if IGNORED_DIRS.contains(&name.as_ref()) {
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
    path: String,
) -> Result<(), String> {
    let mut state_guard = state.lock().map_err(|e| e.to_string())?;
    state_guard.watcher = None;
    state_guard.watched_path = None;

    let watch_path = Path::new(&path);
    if !watch_path.exists() {
        return Err(format!("Directory not found: {}", path));
    }

    let last_events = state_guard.last_events.clone();
    let app_handle = app.clone();

    // Canonicalize base_path for reliable path comparison on Windows
    let base_path: PathBuf =
        std::fs::canonicalize(&path).map_err(|e| format!("Failed to canonicalize path: {}", e))?;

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

                    // Calculate relative path with proper handling for Windows paths
                    let relative_path = match event_path.canonicalize() {
                        Ok(canonical_event_path) => canonical_event_path
                            .strip_prefix(&base_path)
                            .map(|p| p.to_string_lossy().replace("\\", "/"))
                            .unwrap_or_else(|_| event_path.to_string_lossy().replace("\\", "/")),
                        Err(_) => {
                            // File might have been deleted, try direct comparison
                            event_path
                                .strip_prefix(&base_path)
                                .map(|p| p.to_string_lossy().replace("\\", "/"))
                                .unwrap_or_else(|_| event_path.to_string_lossy().replace("\\", "/"))
                        }
                    };

                    let change_event = FileChangeEvent {
                        path: relative_path,
                        kind: event_kind_to_string(&event.kind).to_string(),
                    };

                    app_handle.emit("file-changed", change_event).ok();
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| format!("Failed to create watcher: {}", e))?;

    let mut watcher = watcher;
    watcher
        .watch(watch_path, RecursiveMode::Recursive)
        .map_err(|e| format!("Failed to watch directory: {}", e))?;

    state_guard.watcher = Some(watcher);
    state_guard.watched_path = Some(path);

    Ok(())
}

#[tauri::command]
pub fn stop_watch(state: tauri::State<'_, Mutex<WatcherState>>) -> Result<(), String> {
    let mut state_guard = state.lock().map_err(|e| e.to_string())?;
    state_guard.watcher = None;
    state_guard.watched_path = None;

    // Clear debounce cache to free memory
    if let Ok(mut events) = state_guard.last_events.lock() {
        events.clear();
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, RemoveKind};
    use notify::EventKind;
    use std::fs;
    use std::path::PathBuf;
    use tempfile::TempDir;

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
        let root = project.path().to_string_lossy();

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
        let root = project.to_string_lossy();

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
        let root = project.to_string_lossy();

        assert!(duplicate_file_inner(&root, "link.tex").await.is_err());
        assert!(duplicate_file_inner(&root, "parent/outside.tex")
            .await
            .is_err());
        assert!(!temp.path().join("outside copy.tex").exists());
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
                    path: nested_file.to_string_lossy().to_string(),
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
