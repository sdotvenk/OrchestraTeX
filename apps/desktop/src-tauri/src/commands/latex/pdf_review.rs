use super::{live, snapshot_project_path, synctex};
use crate::commands::fs::{read_bounded_project_file, ProjectState};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{ipc::Response, AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

const PDF_LIMIT: u64 = 20 * 1024 * 1024;
const SIDECAR_LIMIT: u64 = 8 * 1024 * 1024;
const SOURCE_LIMIT: u64 = 256 * 1024;
const SNAPSHOT_LIMIT: usize = 2 * 1024 * 1024;
const CACHE_ENTRIES: usize = 12;
const PROJECT_ENTRIES: usize = 5;
static CACHE: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewBuild {
    id: String,
    project: PathBuf,
    main: PathBuf,
    working_dir: PathBuf,
    created_at: u64,
    sources: HashMap<PathBuf, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildSummary {
    id: String,
    main: PathBuf,
    created_at: u64,
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("pdf-review"))
}

fn valid_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|parsed| parsed.to_string() == id)
}

fn metadata(root: &Path, id: &str) -> Option<ReviewBuild> {
    if !valid_id(id) {
        return None;
    }
    let bytes =
        read_bounded_project_file(root, &Path::new(id).join("build.json"), 14 * 1024 * 1024)
            .ok()?;
    let build: ReviewBuild = serde_json::from_slice(&bytes).ok()?;
    (build.id == id).then_some(build)
}

fn entries(root: &Path) -> Vec<(String, u64)> {
    let mut entries: Vec<_> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|ty| ty.is_dir()))
        .filter_map(|entry| {
            let id = entry.file_name().into_string().ok()?;
            if !valid_id(&id) {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((id, modified.duration_since(UNIX_EPOCH).ok()?.as_secs()))
        })
        .collect();
    entries.sort_unstable_by(|a, b| (b.1, &b.0).cmp(&(a.1, &a.0)));
    entries
}

/// Keep review data in the app cache, outside the repository and agent worktrees.
pub(super) fn retain(
    app: &AppHandle,
    project: &Path,
    main: &Path,
    pdf_path: &Path,
    pdf: &[u8],
    hashes: &HashMap<PathBuf, u64>,
) -> Result<(), String> {
    let root = root(app)?;
    let _guard = CACHE.lock().map_err(|error| error.to_string())?;
    fs::create_dir_all(&root).map_err(|error| error.to_string())?;
    let mut files: Vec<_> = hashes.iter().collect();
    files.sort_by_key(|(path, _)| (path.as_path() != main, path.as_path()));
    let mut sources = HashMap::new();
    let mut remaining = SNAPSHOT_LIMIT;
    for (file, hash) in files.into_iter().take(512) {
        let Ok(relative) = file.strip_prefix(project) else {
            continue;
        };
        let Ok(bytes) =
            read_bounded_project_file(project, relative, SOURCE_LIMIT.min(remaining as u64))
        else {
            continue;
        };
        if live::source_hash(&bytes) == *hash {
            if let Ok(text) = String::from_utf8(bytes) {
                remaining -= text.len();
                sources.insert(relative.to_path_buf(), text);
            }
        }
    }
    let working_dir = main
        .parent()
        .and_then(|dir| dir.strip_prefix(project).ok())
        .ok_or("Invalid main file")?;
    let main = main
        .strip_prefix(project)
        .map_err(|error| error.to_string())?;
    let pdf_relative = pdf_path
        .strip_prefix(project)
        .map_err(|error| error.to_string())?;
    let (sidecar, extension) = ["synctex.gz", "synctex"]
        .into_iter()
        .find_map(|ext| {
            read_bounded_project_file(project, &pdf_relative.with_extension(ext), SIDECAR_LIMIT)
                .ok()
                .map(|data| (data, ext))
        })
        .ok_or("No bounded SyncTeX data")?;
    let id = uuid::Uuid::new_v4().to_string();
    let build = ReviewBuild {
        id: id.clone(),
        project: project.to_path_buf(),
        main: main.to_path_buf(),
        working_dir: working_dir.to_path_buf(),
        created_at: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64,
        sources,
    };
    // Avoid spending cache slots on repeated full builds of the same source and export.
    let previous = entries(&root);
    for (old, _) in previous.iter().take(PROJECT_ENTRIES) {
        if metadata(&root, old).is_some_and(|candidate| {
            candidate.project == project
                && candidate.main == main
                && candidate.sources == build.sources
        }) && read_bounded_project_file(&root, &Path::new(old).join("build.pdf"), PDF_LIMIT)
            .is_ok_and(|bytes| bytes == pdf)
        {
            return Ok(());
        }
    }
    let directory = root.join(&id);
    fs::create_dir(&directory).map_err(|error| error.to_string())?;
    let saved = (|| {
        fs::write(directory.join("build.pdf"), pdf).map_err(|error| error.to_string())?;
        fs::write(directory.join(format!("build.{extension}")), sidecar)
            .map_err(|error| error.to_string())?;
        fs::write(
            directory.join("build.json"),
            serde_json::to_vec(&build).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())
    })();
    if saved.is_err() {
        let _ = fs::remove_dir_all(directory);
        return saved;
    }
    let mut project_entries = 1;
    for (index, (old, _)) in previous.into_iter().enumerate() {
        let candidate = metadata(&root, &old);
        if candidate
            .as_ref()
            .is_some_and(|candidate| candidate.project == project)
        {
            project_entries += 1;
        }
        if index + 1 >= CACHE_ENTRIES
            || candidate.is_none()
            || (project_entries > PROJECT_ENTRIES
                && candidate.is_some_and(|candidate| candidate.project == project))
        {
            let _ = fs::remove_dir_all(root.join(old));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn pdf_review_pick(app: AppHandle) -> Result<Response, String> {
    tokio::task::spawn_blocking(move || {
        let selected = app
            .dialog()
            .file()
            .set_title("Import PDF review")
            .add_filter("PDF", &["pdf"])
            .blocking_pick_file();
        let Some(selected) = selected else {
            return Ok(Response::new(Vec::<u8>::new()));
        };
        let path = dunce::canonicalize(selected.into_path().map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let parent = path.parent().ok_or("Invalid PDF location")?;
        let name = path.file_name().ok_or("Invalid PDF filename")?;
        let bytes = read_bounded_project_file(parent, Path::new(name), PDF_LIMIT)
            .map_err(|_| "Could not read the PDF. Choose a local PDF up to 20 MB.")?;
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn pdf_review_builds(
    app: AppHandle,
    project_state: State<'_, Mutex<ProjectState>>,
    project_path: String,
) -> Result<Vec<BuildSummary>, String> {
    let project = snapshot_project_path(&project_state)?;
    if project != project_path {
        return Err("The active project changed".into());
    }
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = CACHE.lock().map_err(|e| e.to_string())?;
        Ok(entries(&root)
            .into_iter()
            .filter_map(|(id, _)| {
                let build = metadata(&root, &id)?;
                (build.project == Path::new(&project)).then_some(BuildSummary {
                    id,
                    main: build.main,
                    created_at: build.created_at,
                })
            })
            .take(PROJECT_ENTRIES)
            .collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn open_build(root: &Path, id: &str, project: &str) -> Result<ReviewBuild, String> {
    metadata(root, id)
        .filter(|build| build.project == Path::new(project))
        .ok_or_else(|| "This build is no longer available".into())
}

#[tauri::command]
pub async fn pdf_review_build_pdf(
    app: AppHandle,
    project_state: State<'_, Mutex<ProjectState>>,
    project_path: String,
    id: String,
) -> Result<Response, String> {
    let project = snapshot_project_path(&project_state)?;
    if project != project_path {
        return Err("The active project changed".into());
    }
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = CACHE.lock().map_err(|e| e.to_string())?;
        open_build(&root, &id, &project)?;
        read_bounded_project_file(&root, &Path::new(&id).join("build.pdf"), PDF_LIMIT)
            .map(Response::new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
pub struct ReviewPoint {
    page: u32,
    x: f64,
    y: f64,
}

#[derive(Serialize)]
pub struct ReviewLocation {
    file: String,
    line: u32,
}

#[derive(Serialize)]
pub struct ReviewMapping {
    locations: Vec<Option<ReviewLocation>>,
    sources: HashMap<String, String>,
}

#[tauri::command]
pub async fn pdf_review_map(
    app: AppHandle,
    project_state: State<'_, Mutex<ProjectState>>,
    project_path: String,
    id: String,
    points: Vec<ReviewPoint>,
) -> Result<ReviewMapping, String> {
    let project = snapshot_project_path(&project_state)?;
    if project != project_path {
        return Err("The active project changed".into());
    }
    if points.len() > 1200 {
        return Err("Too many PDF positions".into());
    }
    let root = root(&app)?;
    tokio::task::spawn_blocking(move || {
        let _guard = CACHE.lock().map_err(|e| e.to_string())?;
        let build = open_build(&root, &id, &project)?;
        let pdf = root.join(id).join("build.pdf");
        let project = Path::new(&project);
        let working = project.join(&build.working_dir);
        let map = synctex::SyncMap::load_build(&pdf, &root, &working)?;
        let mut sources = HashMap::new();
        let locations = points
            .into_iter()
            .map(|point| {
                let hit = map.edit(point.page, point.x, point.y).ok()?;
                let source = working.join(hit.file);
                let relative = relative_source(&source, project)?;
                let text = build.sources.get(&relative)?;
                let file = relative.to_str()?.replace('\\', "/");
                if !sources.contains_key(&file) {
                    sources.insert(file.clone(), text.clone());
                }
                Some(ReviewLocation {
                    file,
                    line: hit.line,
                })
            })
            .collect();
        Ok(ReviewMapping { locations, sources })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn relative_source(source: &Path, project: &Path) -> Option<PathBuf> {
    // A deleted or renamed source can still be checked against the retained snapshot.
    let relative = source.strip_prefix(project).ok()?;
    let mut normalized = PathBuf::new();
    for part in relative.components() {
        match part {
            std::path::Component::Normal(name) => normalized.push(name),
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir if normalized.pop() => {}
            _ => return None,
        }
    }
    Some(normalized)
}
