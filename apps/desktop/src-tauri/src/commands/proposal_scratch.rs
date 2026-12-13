//! Bounded checkpoint materialization for proposal previews.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use tauri::{Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::Mutex;

const MAX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_FILES: usize = 10_000;

/// Owns the scratch tree; dropping it removes the tree, including on errors.
pub(crate) struct ProposalScratch {
    directory: PathBuf,
}

impl Drop for ProposalScratch {
    fn drop(&mut self) {
        let directory = self.directory.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn_blocking(move || {
                let _ = std::fs::remove_dir_all(directory);
            });
        } else {
            std::thread::spawn(move || {
                let _ = std::fs::remove_dir_all(directory);
            });
        }
    }
}

impl ProposalScratch {
    pub(crate) fn path(&self) -> &Path {
        &self.directory
    }
}

fn safe_path(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if path.as_os_str().is_empty()
        || !path.components().all(|part| match part {
            Component::Normal(name) => !name.eq_ignore_ascii_case(".git"),
            _ => false,
        })
    {
        return Err("Unsafe checkpoint path".into());
    }
    Ok(path.to_path_buf())
}

pub(super) async fn git(project: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = super::util::command("git")
        .args(args)
        .current_dir(project)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(output.stdout)
}

/// Materialize only regular files from a checkpoint, never following symlinks.
/// The cache root must be outside the project. Run this off the UI thread.
#[cfg(test)]
pub(crate) async fn materialize(
    project: &str,
    checkpoint_id: &str,
    cache: &Path,
) -> Result<ProposalScratch, String> {
    let commit = super::checkpoints::resolve_checkpoint_commit(project, checkpoint_id).await?;
    materialize_commit(project, &commit, cache).await
}

pub(super) async fn materialize_commit(
    project: &str,
    commit: &str,
    cache: &Path,
) -> Result<ProposalScratch, String> {
    let root = super::checkpoints::ensure_git_repo(project).await?;
    let cache = tokio::fs::canonicalize(cache)
        .await
        .map_err(|e| e.to_string())?;
    if cache.starts_with(&root) {
        return Err("Proposal cache must be outside the project".into());
    }
    let directory = cache.join(format!("proposal-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&directory)
        .await
        .map_err(|e| e.to_string())?;
    let scratch = ProposalScratch { directory };
    let entries = git(&root, &["ls-tree", "-rz", "--full-tree", commit]).await?;
    let mut batch = super::util::command("git")
        .args(["cat-file", "--batch"])
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut input = batch.stdin.take().ok_or("Missing git stdin")?;
    let mut output = BufReader::new(batch.stdout.take().ok_or("Missing git stdout")?);
    let mut count = 0;
    let mut total = 0_u64;
    for entry in entries
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
    {
        let entry = std::str::from_utf8(entry).map_err(|_| "Non-UTF-8 checkpoint path")?;
        let (header, name) = entry.split_once('\t').ok_or("Invalid checkpoint entry")?;
        let mut fields = header.split_whitespace();
        let mode = fields.next().ok_or("Invalid checkpoint mode")?;
        let kind = fields.next().ok_or("Invalid checkpoint type")?;
        let oid = fields.next().ok_or("Invalid checkpoint object")?;
        // Reject rather than follow symlinks or materialize submodules.
        if kind != "blob" || !matches!(mode, "100644" | "100755") {
            return Err(format!("Unsupported checkpoint entry: {name}"));
        }
        let relative = safe_path(name)?;
        count += 1;
        if count > MAX_FILES {
            return Err("Proposal has too many files".into());
        }
        input
            .write_all(format!("{oid}\n").as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        let mut header = String::new();
        output
            .read_line(&mut header)
            .await
            .map_err(|e| e.to_string())?;
        let mut object = header.split_whitespace();
        if object.next() != Some(oid) || object.next() != Some("blob") {
            return Err("Invalid checkpoint object".into());
        }
        let size: u64 = object
            .next()
            .ok_or("Missing object size")?
            .parse::<u64>()
            .map_err(|e| e.to_string())?;
        total = total.checked_add(size).ok_or("Proposal is too large")?;
        if total > MAX_BYTES {
            return Err("Proposal is too large to preview".into());
        }
        let mut content = vec![0; size as usize];
        output
            .read_exact(&mut content)
            .await
            .map_err(|e| e.to_string())?;
        let mut newline = [0];
        output
            .read_exact(&mut newline)
            .await
            .map_err(|e| e.to_string())?;
        if newline != *b"\n" {
            return Err("Invalid checkpoint object framing".into());
        }
        let target = scratch.path().join(relative);
        if let Some(parent) = target.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| e.to_string())?;
        }
        let mut file = tokio::fs::File::create(target)
            .await
            .map_err(|e| e.to_string())?;
        file.write_all(&content).await.map_err(|e| e.to_string())?;
        file.flush().await.map_err(|e| e.to_string())?;
    }
    drop(input);
    if !batch.wait().await.map_err(|e| e.to_string())?.success() {
        return Err("Failed to read checkpoint objects".into());
    }
    Ok(scratch)
}

// Each entry owns either a running task or its completed scratch tree. Removing an
// entry aborts the task; kill_on_drop stops its compiler and dropping the tree cleans it.
#[derive(Default)]
pub struct ProposalPreviews(Mutex<HashMap<String, PreviewEntry>>);

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalProvenance {
    checkout: String,
    revision: String,
    thread_id: String,
    thread_title: String,
    provider_id: super::agent::types::AgentProviderId,
    model: Option<String>,
    reasoning_effort: Option<String>,
}

struct BuiltProposal {
    scratch: ProposalScratch,
    project: String,
    baseline: String,
    provenance: ProposalProvenance,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposalPdf {
    data: Vec<u8>,
    preview_id: String,
    provenance: ProposalProvenance,
}

pub async fn clean_abandoned_previews(app: &tauri::AppHandle) {
    let Ok(cache) = app.path().app_cache_dir() else {
        return;
    };
    clean_cache(&cache.join("proposal-previews")).await;
}

async fn clean_cache(cache: &Path) {
    let Ok(mut entries) = tokio::fs::read_dir(cache).await else {
        return;
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        if entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_prefix("proposal-"))
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
            && entry.file_type().await.is_ok_and(|kind| kind.is_dir())
        {
            let _ = tokio::fs::remove_dir_all(entry.path()).await;
        }
    }
}

struct PreviewEntry {
    token: uuid::Uuid,
    task: Option<tokio::sync::watch::Sender<bool>>,
    _scratch: Option<ProposalScratch>,
    ready: Option<(String, String, ProposalProvenance)>,
}

impl Drop for PreviewEntry {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            let _ = task.send(true);
        }
    }
}

impl ProposalPreviews {
    pub async fn clear(&self) {
        self.0.lock().await.clear();
    }
}

#[tauri::command]
pub async fn proposal_preview_close(
    state: State<'_, ProposalPreviews>,
    thread_id: String,
) -> Result<(), String> {
    state.0.lock().await.remove(&thread_id);
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn proposal_preview_build(
    app: tauri::AppHandle,
    state: State<'_, ProposalPreviews>,
    project_state: State<'_, std::sync::Mutex<super::fs::ProjectState>>,
    dir: String,
    thread_id: String,
    checkpoint_id: String,
    baseline_id: String,
    main_file: String,
) -> Result<ProposalPdf, String> {
    // Check the selected project before starting any Git or compiler process.
    let project = project_state
        .lock()
        .map_err(|e| e.to_string())?
        .project_path
        .clone()
        .ok_or("No project is open")?;
    let relative = safe_path(&main_file)?;
    if relative
        .extension()
        .and_then(|s| s.to_str())
        .is_none_or(|s| !s.eq_ignore_ascii_case("tex"))
    {
        return Err("Select a .tex main file".into());
    }
    let cache = app
        .path()
        .app_cache_dir()
        .map_err(|e| e.to_string())?
        .join("proposal-previews");
    let token = uuid::Uuid::new_v4();
    let mut entries = state.0.lock().await;
    if project_state
        .lock()
        .map_err(|e| e.to_string())?
        .project_path
        .as_deref()
        != Some(project.as_str())
    {
        return Err("Project changed while starting preview".into());
    }
    let (cancel, mut cancelled) = tokio::sync::watch::channel(false);
    let proposing_thread = thread_id.clone();
    let task = tokio::spawn(async move {
        let (open, checkout) = super::checkpoints::require_open_checkout(&app, &dir).await?;
        if open != project {
            return Err("Project changed while starting preview".into());
        }
        let store = app
            .state::<super::agent::AgentManagerState>()
            .get_store(&app)
            .await?;
        let summary = store
            .get_thread_summary(&project, &proposing_thread)
            .await?
            .ok_or("Proposing thread is unavailable")?;
        summary.provider_id.require_enabled()?;
        if store.workspace_root(&project, &summary)?.as_path() != Path::new(&checkout) {
            return Err("Proposal belongs to another folder".into());
        }
        let baseline = super::checkpoints::resolve_proposal_turn(
            &checkout,
            &proposing_thread,
            &baseline_id,
            "before",
        )
        .await?;
        let revision = super::checkpoints::resolve_proposal_turn(
            &checkout,
            &proposing_thread,
            &checkpoint_id,
            "after",
        )
        .await?;
        let provenance = ProposalProvenance {
            checkout,
            revision,
            thread_id: proposing_thread,
            thread_title: summary.title,
            provider_id: summary.provider_id,
            model: summary.model,
            reasoning_effort: summary.reasoning_effort,
        };
        tokio::fs::create_dir_all(&cache)
            .await
            .map_err(|e| e.to_string())?;
        let scratch = tokio::select! {
            result = materialize_commit(&provenance.checkout, &provenance.revision, &cache) => result?,
            _ = cancelled.changed() => return Err("Proposal preview cancelled".into()),
        };
        let root = tokio::fs::canonicalize(scratch.path())
            .await
            .map_err(|e| e.to_string())?;
        let main = super::util::canonical_project_file(&root, &relative)?;
        if !tokio::fs::metadata(&main)
            .await
            .map_err(|e| e.to_string())?
            .is_file()
        {
            return Err("Main file does not exist in this checkpoint".to_string());
        }
        let output = root.join(format!(".proposal-output-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&output)
            .await
            .map_err(|e| e.to_string())?;
        super::latex::build_proposal(&main, &output, &mut cancelled).await?;
        let filename = main.file_name().ok_or("Invalid main file")?;
        let pdf = output.join(filename).with_extension("pdf");
        let data = tokio::fs::read(pdf).await.map_err(|e| e.to_string())?;
        Ok::<_, String>((
            BuiltProposal {
                scratch,
                project,
                baseline,
                provenance,
            },
            data,
        ))
    });
    entries.insert(
        thread_id.clone(),
        PreviewEntry {
            token,
            task: Some(cancel),
            _scratch: None,
            ready: None,
        },
    );
    drop(entries);
    let result = task
        .await
        .map_err(|_| "Proposal preview cancelled".to_string())?;
    let mut entries = state.0.lock().await;
    if entries
        .get(&thread_id)
        .is_none_or(|entry| entry.token != token)
    {
        return Err("Proposal preview cancelled".into());
    }
    match result {
        Ok((built, data)) => {
            entries.insert(
                thread_id,
                PreviewEntry {
                    token,
                    task: None,
                    _scratch: Some(built.scratch),
                    ready: Some((built.project, built.baseline, built.provenance.clone())),
                },
            );
            Ok(ProposalPdf {
                data,
                preview_id: token.to_string(),
                provenance: built.provenance,
            })
        }
        Err(error) => {
            entries.remove(&thread_id);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn proposal_preview_accept(
    app: tauri::AppHandle,
    state: State<'_, ProposalPreviews>,
    thread_id: String,
    preview_id: String,
) -> Result<(), String> {
    // Project changes take the write side before clearing these previews.
    let agents = app.state::<super::agent::AgentManagerState>();
    let _lifecycle = agents.lifecycle.read().await;
    let (project, baseline, provenance) = state
        .0
        .lock()
        .await
        .get(&thread_id)
        .filter(|entry| entry.token.to_string() == preview_id)
        .and_then(|entry| entry.ready.clone())
        .ok_or("This proposal preview has closed or changed")?;
    super::checkpoints::accept_proposal(
        &app,
        &project,
        &provenance.checkout,
        &baseline,
        &provenance.revision,
    )
    .await?;
    let mut entries = state.0.lock().await;
    if entries
        .get(&thread_id)
        .is_some_and(|entry| entry.token.to_string() == preview_id)
    {
        entries.remove(&thread_id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn wait_removed(path: &Path) {
        for _ in 0..100 {
            if !path.exists() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("scratch directory was not removed");
    }

    #[test]
    fn rejects_unsafe_paths() {
        for path in ["", "../outside", "/absolute", ".git/config", "a/../../b"] {
            assert!(safe_path(path).is_err(), "{path}");
        }
        assert_eq!(
            safe_path("chapters/main.tex").unwrap(),
            PathBuf::from("chapters/main.tex")
        );
    }

    #[tokio::test]
    async fn startup_removes_abandoned_previews_and_preserves_other_cache_entries() {
        let cache = tempfile::tempdir().unwrap();
        let abandoned = cache
            .path()
            .join(format!("proposal-{}", uuid::Uuid::new_v4()));
        let unrelated = cache.path().join("proposal-not-an-id");
        std::fs::create_dir(&abandoned).unwrap();
        std::fs::create_dir(&unrelated).unwrap();
        clean_cache(cache.path()).await;
        assert!(!abandoned.exists());
        assert!(unrelated.exists());
    }

    #[tokio::test]
    async fn scratch_is_removed_on_drop() {
        let cache = tempfile::tempdir().unwrap();
        let directory = cache.path().join("proposal-test");
        std::fs::create_dir(&directory).unwrap();
        let scratch = ProposalScratch { directory };
        let path = scratch.path().to_owned();
        std::fs::write(path.join("main.tex"), "test").unwrap();
        drop(scratch);
        wait_removed(&path).await;
    }
    #[tokio::test]
    async fn replacing_and_clearing_entries_removes_scratch_trees() {
        let cache = tempfile::tempdir().unwrap();
        let first = cache.path().join("first");
        let second = cache.path().join("second");
        std::fs::create_dir(&first).unwrap();
        std::fs::create_dir(&second).unwrap();
        let previews = ProposalPreviews::default();
        let entry = |directory| PreviewEntry {
            token: uuid::Uuid::new_v4(),
            task: None,
            _scratch: Some(ProposalScratch { directory }),
            ready: None,
        };
        previews
            .0
            .lock()
            .await
            .insert("thread".into(), entry(first.clone()));
        previews
            .0
            .lock()
            .await
            .insert("thread".into(), entry(second.clone()));
        wait_removed(&first).await;
        assert!(second.exists());
        previews.clear().await;
        wait_removed(&second).await;
    }

    #[tokio::test]
    async fn removing_entry_aborts_running_task_and_cleans_scratch() {
        let cache = tempfile::tempdir().unwrap();
        let directory = cache.path().join("running");
        std::fs::create_dir(&directory).unwrap();
        let scratch = ProposalScratch {
            directory: directory.clone(),
        };
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (cancel, mut cancelled) = tokio::sync::watch::channel(false);
        let task = tokio::spawn(async move {
            let _scratch = scratch;
            let _ = ready_tx.send(());
            let _ = cancelled.changed().await;
        });
        ready_rx.await.unwrap();
        let previews = ProposalPreviews::default();
        previews.0.lock().await.insert(
            "thread".into(),
            PreviewEntry {
                token: uuid::Uuid::new_v4(),
                task: Some(cancel),
                _scratch: None,
                ready: None,
            },
        );
        previews.clear().await;
        task.await.unwrap();
        wait_removed(&directory).await;
    }

    #[tokio::test]
    async fn materializes_checkpoint_and_removes_it_on_drop() {
        let project = tempfile::tempdir().unwrap();
        let cache = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| {
            let output = std::process::Command::new("git")
                .args(args)
                .current_dir(project.path())
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "test@example.invalid"]);
        run(&["config", "user.name", "Test"]);
        std::fs::write(project.path().join("main.tex"), "checkpoint").unwrap();
        let large_content = "multi-chunk content\n".repeat(16_384);
        std::fs::write(project.path().join("large.tex"), &large_content).unwrap();
        run(&["add", "main.tex", "large.tex"]);
        run(&["commit", "-qm", "checkpoint"]);
        run(&[
            "update-ref",
            "refs/worktree/orchestratex/checkpoints/test",
            "HEAD",
        ]);
        std::fs::write(project.path().join("main.tex"), "working tree").unwrap();
        let scratch = materialize(project.path().to_str().unwrap(), "test", cache.path())
            .await
            .unwrap();
        let path = scratch.path().to_owned();
        assert_eq!(
            std::fs::read_to_string(path.join("main.tex")).unwrap(),
            "checkpoint"
        );
        assert_eq!(
            std::fs::read_to_string(path.join("large.tex")).unwrap(),
            large_content
        );
        assert!(
            materialize(project.path().to_str().unwrap(), "test", project.path())
                .await
                .is_err()
        );
        drop(scratch);
        wait_removed(&path).await;
    }
}
