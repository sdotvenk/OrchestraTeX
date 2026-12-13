use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;

pub(crate) static RESTORE_GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// Git keeps these refs local to the checkout that created them.
const CHECKPOINT_REF_PREFIX: &str = "refs/worktree/orchestratex/checkpoints/";
static TEMP_INDEX_COUNTER: AtomicU64 = AtomicU64::new(1);
static REPO_LOCKS: OnceLock<std::sync::Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>> =
    OnceLock::new();

fn repo_lock(repo_root: &Path) -> Arc<tokio::sync::Mutex<()>> {
    let map = REPO_LOCKS.get_or_init(|| std::sync::Mutex::new(HashMap::new()));
    let mut guard = map.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(repo_root.to_path_buf())
        .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
        .clone()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointInfo {
    pub id: String,
    pub ref_name: String,
    pub commit_oid: String,
    pub tree_oid: String,
    pub message: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffFile {
    pub path: String,
    pub status: String,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointDiffResult {
    pub from_id: String,
    pub to_id: Option<String>,
    pub diff_text: String,
    pub files: Vec<CheckpointDiffFile>,
    pub working_tree: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreCheckpointResult {
    pub restored_id: String,
    pub safety_checkpoint: CheckpointInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelInfo {
    pub name: String,
    pub commit_oid: String,
    pub message: String,
    pub created_at: String,
}

struct TempIndexGuard {
    path: PathBuf,
}

impl TempIndexGuard {
    fn new() -> Self {
        let seq = TEMP_INDEX_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = std::env::temp_dir().join(format!("orchestratex-git-index-{pid}-{seq}"));
        let _ = std::fs::remove_file(&path);
        Self { path }
    }

    fn path_str(&self) -> String {
        self.path.to_string_lossy().to_string()
    }
}

impl Drop for TempIndexGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn validate_ref_component(name: &str, kind: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 128 {
        return Err(format!("Invalid {kind}: must be 1..=128 characters"));
    }
    if name.starts_with('/')
        || name.ends_with('/')
        || name.starts_with('.')
        || name.ends_with('.')
        || name.ends_with(".lock")
        || name.contains("..")
        || name.contains("//")
        || name.contains("@{")
    {
        return Err(format!("Invalid {kind}: unsafe ref syntax"));
    }
    for ch in name.chars() {
        if ch.is_control()
            || ch.is_whitespace()
            || matches!(ch, '~' | '^' | ':' | '?' | '*' | '[' | '\\')
        {
            return Err(format!("Invalid {kind}: disallowed character '{ch}'"));
        }
    }
    Ok(())
}

/// Git for checkpoint snapshots. Snapshots must restore the exact bytes they captured, so
/// line-ending conversion (on by default for Git for Windows) is turned off for them.
fn checkpoint_git_command(cwd: &str) -> tokio::process::Command {
    let mut cmd = super::git::checkout_git_command(cwd);
    cmd.args(["-c", "core.autocrlf=false", "-c", "core.safecrlf=false"]);
    cmd
}

async fn run_git_env(cwd: &str, args: &[&str], envs: &[(&str, &str)]) -> Result<String, String> {
    let mut cmd = checkpoint_git_command(cwd);
    cmd.args(args).current_dir(cwd);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let output = cmd.output().await.map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

async fn run_git_stdin_env(
    cwd: &str,
    args: &[&str],
    stdin_data: &str,
    env: &[(&str, &str)],
) -> Result<(String, String), String> {
    let mut cmd = checkpoint_git_command(cwd);
    cmd.env("LC_ALL", "C");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    cmd.envs(env.iter().copied());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(stdin_data.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
    }
    let output = child.wait_with_output().await.map_err(|e| e.to_string())?;
    if output.status.success() {
        Ok((
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ))
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        Err(stderr)
    }
}

pub(super) async fn require_open_checkout(
    app: &AppHandle,
    requested: &str,
) -> Result<(String, String), String> {
    let state = app.state::<std::sync::Mutex<super::fs::ProjectState>>();
    let project = super::fs::open_project_path(&state)?;
    let requested = dunce::canonicalize(requested).map_err(|_| "Checkout is unavailable")?;
    if requested == Path::new(&project) {
        return Ok((project.clone(), project));
    }
    let store = app
        .state::<super::agent::AgentManagerState>()
        .get_store(app)
        .await?;
    for thread in store.list_threads(&project).await? {
        if thread.workspace_path.as_deref().map(Path::new) == Some(requested.as_path()) {
            store.workspace_root(&project, &thread)?;
            let checkout = requested.to_str().ok_or("Invalid checkout path")?;
            require_shared_repository(&project, checkout).await?;
            super::fs::require_open_project(&state, &project)?;
            return Ok((project, checkout.to_owned()));
        }
    }
    Err("Checkout is outside the active project and its thread worktrees".into())
}

async fn git_common_directory(checkout: &str) -> Result<PathBuf, String> {
    let path = run_git_env(checkout, &["rev-parse", "--git-common-dir"], &[]).await?;
    tokio::fs::canonicalize(Path::new(checkout).join(path.trim()))
        .await
        .map_err(|error| error.to_string())
}

async fn require_shared_repository(project: &str, checkout: &str) -> Result<(), String> {
    if project != checkout {
        let (project_git, checkout_git) = tokio::try_join!(
            git_common_directory(project),
            git_common_directory(checkout)
        )?;
        if project_git != checkout_git {
            return Err("The thread worktree belongs to a different Git repository".into());
        }
    }
    Ok(())
}

pub(crate) async fn ensure_git_repo(dir: &str) -> Result<PathBuf, String> {
    if dir.trim().is_empty() || !Path::new(dir).is_dir() {
        return Err("Project directory does not exist".to_string());
    }
    let toplevel = run_git_env(dir, &["rev-parse", "--show-toplevel"], &[])
        .await
        .map_err(|_| "Not a Git repository".to_string())?;
    let root = tokio::fs::canonicalize(toplevel.trim())
        .await
        .map_err(|error| error.to_string())?;
    let selected = tokio::fs::canonicalize(dir)
        .await
        .map_err(|error| error.to_string())?;
    if selected != root {
        return Err("Open the Git checkout root to use checkpoints".to_string());
    }
    Ok(root)
}

async fn resolve_real_index_path(dir: &str) -> Result<PathBuf, String> {
    let raw = run_git_env(dir, &["rev-parse", "--git-path", "index"], &[]).await?;
    let p = PathBuf::from(raw.trim());
    if p.is_absolute() {
        Ok(p)
    } else {
        Ok(Path::new(dir).join(p))
    }
}

async fn write_working_tree_to_temp_index(
    dir: &str,
    idx: &TempIndexGuard,
) -> Result<String, String> {
    let idx_path = idx.path_str();
    let envs = [("GIT_INDEX_FILE", idx_path.as_str())];

    let real_index = resolve_real_index_path(dir).await?;
    if tokio::fs::try_exists(&real_index).await.unwrap_or(false) {
        tokio::fs::copy(&real_index, &idx.path)
            .await
            .map_err(|e| format!("Failed to seed temp index: {e}"))?;
    } else if run_git_env(dir, &["rev-parse", "--verify", "HEAD"], &[])
        .await
        .is_ok()
    {
        run_git_env(dir, &["read-tree", "HEAD"], &envs).await?;
    }

    run_git_env(dir, &["add", "-A"], &envs).await?;
    let tree_oid = run_git_env(dir, &["write-tree"], &envs).await?;
    Ok(tree_oid.trim().to_string())
}

async fn compute_working_tree_identity(
    dir: &str,
    known_working_tree_oid: Option<&str>,
) -> Result<String, String> {
    let head_oid = run_git_env(dir, &["rev-parse", "--verify", "HEAD"], &[])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "UNBORN".to_string());

    let index_tree_oid = run_git_env(dir, &["write-tree"], &[])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "NO_INDEX".to_string());

    let working_tree_oid = match known_working_tree_oid {
        Some(oid) => oid.to_string(),
        None => {
            let idx = TempIndexGuard::new();
            write_working_tree_to_temp_index(dir, &idx).await?
        }
    };

    Ok(format!("{head_oid}:{index_tree_oid}:{working_tree_oid}"))
}

fn next_checkpoint_id() -> String {
    let seq = TEMP_INDEX_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("cp-{nanos}-{seq}")
}

async fn checkpoint_create_locked(
    dir: &str,
    id: Option<String>,
    message: Option<String>,
    commit_env: &[(&str, &str)],
) -> Result<CheckpointInfo, String> {
    let cp_id = match id {
        Some(custom) => {
            validate_ref_component(&custom, "checkpoint id")?;
            custom
        }
        None => next_checkpoint_id(),
    };
    let ref_name = format!("{CHECKPOINT_REF_PREFIX}{cp_id}");
    let msg = message.unwrap_or_else(|| format!("Checkpoint {cp_id}"));

    let idx = TempIndexGuard::new();
    let tree_oid = write_working_tree_to_temp_index(dir, &idx).await?;

    let head_oid = run_git_env(dir, &["rev-parse", "--verify", "HEAD"], &[])
        .await
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let commit_oid = if let Some(parent) = head_oid.as_deref() {
        run_git_env(
            dir,
            &["commit-tree", &tree_oid, "-p", parent, "-m", &msg],
            commit_env,
        )
        .await?
    } else {
        run_git_env(dir, &["commit-tree", &tree_oid, "-m", &msg], commit_env).await?
    };
    let commit_oid = commit_oid.trim().to_string();

    run_git_env(dir, &["update-ref", &ref_name, &commit_oid], &[]).await?;

    let created_at = run_git_env(dir, &["show", "-s", "--format=%cI", &commit_oid], &[])
        .await
        .unwrap_or_default()
        .trim()
        .to_string();

    Ok(CheckpointInfo {
        id: cp_id,
        ref_name,
        commit_oid,
        tree_oid,
        message: msg,
        created_at,
    })
}

#[tauri::command]
pub async fn checkpoint_create(
    app: AppHandle,
    dir: String,
    id: Option<String>,
    message: Option<String>,
) -> Result<CheckpointInfo, String> {
    let (_, dir) = require_open_checkout(&app, &dir).await?;
    create_checkpoint(dir, id, message).await
}

pub(crate) async fn create_checkpoint(
    dir: String,
    id: Option<String>,
    message: Option<String>,
) -> Result<CheckpointInfo, String> {
    let repo_root = ensure_git_repo(&dir).await?;
    let lock = repo_lock(&repo_root);
    let _guard = lock.lock().await;
    checkpoint_create_locked(&dir, id, message, &[]).await
}

pub(crate) fn turn_checkpoint_id(message_id: &str, phase: &str) -> String {
    format!("turn-{message_id}-{phase}")
}

pub(crate) async fn create_turn_checkpoint(
    dir: &str,
    message_id: &str,
    phase: &str,
    metadata: String,
) -> Result<(), String> {
    let id = turn_checkpoint_id(message_id, phase);
    let root = ensure_git_repo(dir).await?;
    let lock = repo_lock(&root);
    let _guard = lock.lock().await;
    if find_checkpoint_commit(dir, &id).await?.is_some() {
        return Ok(());
    }

    // These commits stay in the app's private refs. Automatic snapshots must
    // also work before the user configures Git author and committer identity.
    let identity = [
        ("GIT_AUTHOR_NAME", "OrchestraTeX"),
        ("GIT_AUTHOR_EMAIL", "orchestratex@localhost"),
        ("GIT_COMMITTER_NAME", "OrchestraTeX"),
        ("GIT_COMMITTER_EMAIL", "orchestratex@localhost"),
    ];
    checkpoint_create_locked(dir, Some(id), Some(metadata), &identity).await?;
    Ok(())
}

#[tauri::command]
pub async fn checkpoint_list(app: AppHandle, dir: String) -> Result<Vec<CheckpointInfo>, String> {
    let (_, dir) = require_open_checkout(&app, &dir).await?;
    list_checkpoints(dir).await
}

pub(crate) async fn list_checkpoints(dir: String) -> Result<Vec<CheckpointInfo>, String> {
    ensure_git_repo(&dir).await?;
    let out = run_git_env(
        &dir,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)%09%(objectname)%09%(tree)%09%(contents:subject)%09%(committerdate:iso8601-strict)",
            CHECKPOINT_REF_PREFIX,
        ],
        &[],
    )
    .await?;

    let mut items = Vec::new();
    for line in out.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(5, '\t').collect();
        if parts.len() < 5 {
            continue;
        }
        let ref_name = parts[0].to_string();
        let id = ref_name
            .strip_prefix(CHECKPOINT_REF_PREFIX)
            .unwrap_or(&ref_name)
            .to_string();
        items.push(CheckpointInfo {
            id,
            ref_name,
            commit_oid: parts[1].to_string(),
            tree_oid: parts[2].to_string(),
            message: parts[3].to_string(),
            created_at: parts[4].to_string(),
        });
    }
    Ok(items)
}

pub(crate) async fn resolve_checkpoint_commit(dir: &str, id: &str) -> Result<String, String> {
    find_checkpoint_commit(dir, id)
        .await?
        .ok_or_else(|| format!("Checkpoint '{id}' not found"))
}

async fn find_checkpoint_commit(dir: &str, id: &str) -> Result<Option<String>, String> {
    validate_ref_component(id, "checkpoint id")?;
    let ref_name = format!("{CHECKPOINT_REF_PREFIX}{id}");
    Ok(
        run_git_env(dir, &["rev-parse", "--verify", "--quiet", &ref_name], &[])
            .await
            .ok()
            .map(|oid| oid.trim().to_string()),
    )
}

fn parse_numstat_and_status(numstat: &str, name_status: &str) -> Vec<CheckpointDiffFile> {
    use std::collections::HashMap;
    let mut statuses: HashMap<String, String> = HashMap::new();
    for line in name_status.lines() {
        let mut parts = line.splitn(2, '\t');
        if let (Some(code), Some(path)) = (parts.next(), parts.next()) {
            let status = match code.chars().next() {
                Some('A') => "added",
                Some('M') => "modified",
                Some('D') => "deleted",
                Some('R') => "renamed",
                Some('C') => "copied",
                _ => "unknown",
            };
            statuses.insert(path.to_string(), status.to_string());
        }
    }

    let mut files = Vec::new();
    for line in numstat.lines() {
        let parts: Vec<&str> = line.splitn(3, '\t').collect();
        if parts.len() < 3 {
            continue;
        }
        let additions = parts[0].parse::<usize>().unwrap_or(0);
        let deletions = parts[1].parse::<usize>().unwrap_or(0);
        let path = parts[2].to_string();
        let status = statuses
            .get(&path)
            .cloned()
            .unwrap_or_else(|| "modified".to_string());
        files.push(CheckpointDiffFile {
            path,
            status,
            additions,
            deletions,
        });
    }
    files
}

#[tauri::command]
pub async fn checkpoint_diff(
    app: AppHandle,
    dir: String,
    from_id: String,
    to_id: Option<String>,
) -> Result<CheckpointDiffResult, String> {
    let (_, dir) = require_open_checkout(&app, &dir).await?;
    diff_checkpoints(dir, from_id, to_id).await
}

async fn diff_checkpoints(
    dir: String,
    from_id: String,
    to_id: Option<String>,
) -> Result<CheckpointDiffResult, String> {
    ensure_git_repo(&dir).await?;
    let from_oid = resolve_checkpoint_commit(&dir, &from_id).await?;

    let (to_tree_or_commit, known_wt_oid) = match &to_id {
        Some(target) => (resolve_checkpoint_commit(&dir, target).await?, None),
        None => {
            let idx = TempIndexGuard::new();
            let wt_oid = write_working_tree_to_temp_index(&dir, &idx).await?;
            (wt_oid.clone(), Some(wt_oid))
        }
    };

    let diff_text = run_git_env(&dir, &["diff", &from_oid, &to_tree_or_commit], &[]).await?;
    let numstat = run_git_env(
        &dir,
        &["diff", "--numstat", &from_oid, &to_tree_or_commit],
        &[],
    )
    .await?;
    let name_status = run_git_env(
        &dir,
        &["diff", "--name-status", &from_oid, &to_tree_or_commit],
        &[],
    )
    .await?;

    let files = parse_numstat_and_status(&numstat, &name_status);
    let working_tree = compute_working_tree_identity(&dir, known_wt_oid.as_deref()).await?;

    Ok(CheckpointDiffResult {
        from_id,
        to_id,
        diff_text,
        files,
        working_tree,
    })
}

async fn ensure_restore_preserves_ignored(dir: &str, target_tree: &str) -> Result<(), String> {
    let ignored_out = run_git_env(
        dir,
        &[
            "ls-files",
            "-z",
            "--others",
            "--ignored",
            "--exclude-standard",
        ],
        &[],
    )
    .await?;
    let ignored: std::collections::HashSet<&str> =
        ignored_out.split('\0').filter(|l| !l.is_empty()).collect();
    if ignored.is_empty() {
        return Ok(());
    }

    let tree_files_out =
        run_git_env(dir, &["ls-tree", "-rz", "--name-only", target_tree], &[]).await?;
    for path in tree_files_out.split('\0').filter(|path| !path.is_empty()) {
        if ignored.contains(path) {
            return Err(format!(
                "Restore aborted: target checkpoint would overwrite existing ignored path '{path}'"
            ));
        }
    }
    Ok(())
}

async fn require_idle_checkout(app: &AppHandle, project: &str, dir: &str) -> Result<(), String> {
    let store = app
        .state::<super::agent::AgentManagerState>()
        .get_store(app)
        .await?;
    if store.list_threads(project).await?.iter().any(|thread| {
        matches!(thread.status.as_str(), "running" | "waiting_input")
            && dunce::canonicalize(thread.effective_workspace_path())
                .ok()
                .as_deref()
                == Some(Path::new(dir))
    }) {
        return Err("Wait for running turns in this checkout before restoring files".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn checkpoint_restore(
    app: AppHandle,
    dir: String,
    id: String,
    expected_working_tree: String,
) -> Result<RestoreCheckpointResult, String> {
    let _gate = RESTORE_GATE.lock().await;
    let _writes = super::fs::PROJECT_WRITES.lock().await;
    let (project, dir) = require_open_checkout(&app, &dir).await?;
    require_idle_checkout(&app, &project, &dir).await?;
    restore_snapshot(dir, id, expected_working_tree).await
}

async fn require_preview(dir: &str, expected: &str, tree: Option<&str>) -> Result<(), String> {
    if expected != compute_working_tree_identity(dir, tree).await? {
        return Err(
            "Stale preview: working tree, index, or HEAD changed since the diff was generated"
                .into(),
        );
    }
    Ok(())
}

async fn restore_snapshot(
    dir: String,
    id: String,
    expected_working_tree: String,
) -> Result<RestoreCheckpointResult, String> {
    let repo_root = ensure_git_repo(&dir).await?;
    let lock = repo_lock(&repo_root);
    let _guard = lock.lock().await;
    require_preview(&dir, &expected_working_tree, None).await?;
    let target = resolve_checkpoint_commit(&dir, &id).await?;
    let message = run_git_env(&dir, &["show", "-s", "--format=%B", &target], &[]).await?;
    if serde_json::from_str::<serde_json::Value>(&message)
        .is_ok_and(|value| value["type"] == "agentTurn")
    {
        return Err("Use Revert turn to restore changes from an agent turn checkpoint".into());
    }
    let target_tree = run_git_env(&dir, &["rev-parse", &format!("{target}^{{tree}}")], &[]).await?;
    install_tree(&dir, &id, &expected_working_tree, target_tree.trim()).await
}

async fn install_tree(
    dir: &str,
    id: &str,
    expected: &str,
    target: &str,
) -> Result<RestoreCheckpointResult, String> {
    let safety_checkpoint = checkpoint_create_locked(
        dir,
        None,
        Some(format!("Safety checkpoint before restoring {id}")),
        &[],
    )
    .await?;

    ensure_restore_preserves_ignored(dir, target).await?;
    let index = TempIndexGuard::new();
    let current = write_working_tree_to_temp_index(dir, &index).await?;
    require_preview(dir, expected, Some(&current)).await?;
    let index_path = index.path_str();
    // The two-tree merge verifies the worktree against the temporary index
    // and refuses dirty paths instead of resetting them unconditionally.
    run_git_env(
        dir,
        &["read-tree", "-m", "-u", &current, target],
        &[("GIT_INDEX_FILE", &index_path)],
    )
    .await
    .map_err(|error| format!("Restore could not safely update the checkout: {error}"))?;
    Ok(RestoreCheckpointResult {
        restored_id: id.into(),
        safety_checkpoint,
    })
}

fn turn_messages<'a>(
    thread: &'a super::agent::types::AgentThread,
    message_id: &str,
) -> Result<&'a [super::agent::types::AgentMessage], String> {
    let start = thread
        .messages
        .iter()
        .position(|message| message.id == message_id && message.role == "user")
        .ok_or("Turn not found in this thread")?;
    let responses = &thread.messages[start + 1..];
    let end = responses
        .iter()
        .position(|message| message.role == "user")
        .unwrap_or(responses.len());
    Ok(&responses[..end])
}

mod turn_edits;
use turn_edits::attribute_text_edits;

fn recorded_edit_patches(
    thread: &super::agent::types::AgentThread,
    message_id: &str,
    dir: &str,
) -> Result<Vec<(String, String)>, String> {
    use super::agent::types::{AgentPart, AgentProviderId};
    let messages = turn_messages(thread, message_id)?;
    let unavailable =
        "Cannot safely revert this turn because it has no complete recorded edit patches";
    let mut patches = Vec::new();
    for message in messages {
        if message.provider_id != Some(AgentProviderId::Codex) {
            continue;
        }
        for part in &message.parts {
            let AgentPart::Tool {
                tool,
                status,
                input,
                ..
            } = part
            else {
                continue;
            };
            if tool != "edit" || status != "completed" {
                continue;
            }
            let changes = input["changes"].as_array().ok_or(unavailable)?;
            for edit in changes {
                if edit["kind"]["type"] != "update"
                    || !edit["kind"]["move_path"].is_null()
                    || !edit["kind"]["movePath"].is_null()
                {
                    return Err(unavailable.into());
                }
                let path = edit["path"].as_str().ok_or(unavailable)?;
                let diff = edit["diff"].as_str().ok_or(unavailable)?;
                patches.push(recorded_edit_patch(dir, path, diff)?);
            }
        }
    }
    if patches.is_empty() {
        return Err(unavailable.into());
    }
    Ok(patches)
}

fn recorded_edit_path(dir: &str, path: &str) -> Result<String, String> {
    let path = Path::new(path);
    let path = if path.is_absolute() {
        path.strip_prefix(dir).ok()
    } else {
        Some(path)
    };
    let path = path
        .and_then(Path::to_str)
        .ok_or("Recorded edit is outside the checkout")?;
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    if path.contains(['\\', '"', ':'])
        || path.chars().any(char::is_control)
        || path.split('/').any(|part| {
            part.is_empty() || matches!(part, "." | "..") || part.eq_ignore_ascii_case(".git")
        })
    {
        return Err("Recorded edit is outside the checkout".into());
    }
    Ok(path.to_owned())
}

fn recorded_edit_patch(dir: &str, path: &str, diff: &str) -> Result<(String, String), String> {
    let path = recorded_edit_path(dir, path)?;
    let hunks: Vec<_> = diff
        .split_terminator('\n')
        .skip_while(|line| !line.starts_with("@@ "))
        .collect();
    if hunks.is_empty()
        || hunks.iter().any(|line| {
            !line.starts_with("@@ ")
                && !line.starts_with([' ', '+', '-'])
                && *line != r"\ No newline at end of file"
        })
    {
        return Err("Recorded edit has an unsupported patch format".into());
    }
    Ok((
        path.to_owned(),
        format!(
            "diff --git \"a/{path}\" \"b/{path}\"\n--- \"a/{path}\"\n+++ \"b/{path}\"\n{}\n",
            hunks.join("\n")
        ),
    ))
}

async fn invert_recorded_edits(
    dir: &str,
    before: &str,
    current: &str,
    patches: &[(String, String)],
) -> Result<String, String> {
    let idx = TempIndexGuard::new();
    let idx_path = idx.path_str();
    let env = [("GIT_INDEX_FILE", idx_path.as_str())];
    run_git_env(dir, &["read-tree", before], &env).await?;
    for (path, patch) in patches {
        let (stats, _) =
            run_git_stdin_env(dir, &["apply", "--numstat", "-z", "-"], patch, &env).await?;
        let parsed_path = stats
            .strip_suffix('\0')
            .and_then(|line| line.splitn(3, '\t').nth(2));
        if parsed_path != Some(path.as_str()) {
            return Err("Recorded edit does not match its file path".into());
        }
        let (_, report) = run_git_stdin_env(
            dir,
            &[
                "-c",
                "apply.ignoreWhitespace=no",
                "apply",
                "--cached",
                "--verbose",
                "--whitespace=nowarn",
                "-",
            ],
            patch,
            &env,
        )
        .await
        .map_err(|error| {
            format!("Cannot attribute the edit against the turn's starting files: {error}")
        })?;
        if report.contains("(offset ") {
            return Err(
                "Cannot attribute the edit because its recorded location moved during the turn"
                    .into(),
            );
        }
    }
    let attributed_after = run_git_env(dir, &["write-tree"], &env).await?;
    reverse_tree_delta(dir, before, attributed_after.trim(), current).await
}

async fn reverse_tree_delta(
    dir: &str,
    before: &str,
    attributed_after: &str,
    current: &str,
) -> Result<String, String> {
    apply_tree_delta(dir, before, attributed_after, current, true)
        .await
        .map_err(|error| format!("Revert conflicts with changes in the current checkout: {error}"))
}

async fn apply_tree_delta(
    dir: &str,
    from: &str,
    to: &str,
    current: &str,
    reverse: bool,
) -> Result<String, String> {
    let idx = TempIndexGuard::new();
    let idx_path = idx.path_str();
    let env = [("GIT_INDEX_FILE", idx_path.as_str())];
    let patch = run_git_env(
        dir,
        &[
            "diff",
            "--full-index",
            "--binary",
            "--no-renames",
            "--no-textconv",
            "--no-ext-diff",
            from,
            to,
        ],
        &[],
    )
    .await?;
    if patch.is_empty() {
        return if reverse {
            Err("The recorded edits made no net changes".into())
        } else {
            Ok(current.to_owned())
        };
    }
    run_git_env(dir, &["read-tree", current], &env).await?;
    let mut args = vec![
        "-c",
        "apply.ignoreWhitespace=no",
        "apply",
        "--cached",
        "--3way",
        "--whitespace=nowarn",
    ];
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    run_git_stdin_env(dir, &args, &patch, &env).await?;
    run_git_env(dir, &["write-tree"], &env)
        .await
        .map(|tree| tree.trim().to_owned())
}

pub(super) async fn resolve_proposal_turn(
    dir: &str,
    thread_id: &str,
    checkpoint_id: &str,
    phase: &str,
) -> Result<String, String> {
    let commit = resolve_checkpoint_commit(dir, checkpoint_id).await?;
    validate_turn_checkpoint(dir, thread_id, &commit, phase).await?;
    Ok(commit)
}

pub(super) async fn find_turn_checkpoint(
    dir: &str,
    thread_id: &str,
    message_id: &str,
    phase: &str,
) -> Result<Option<String>, String> {
    let id = turn_checkpoint_id(message_id, phase);
    let Some(commit) = find_checkpoint_commit(dir, &id).await? else {
        return Ok(None);
    };
    validate_turn_checkpoint(dir, thread_id, &commit, phase).await?;
    Ok(Some(commit))
}

async fn validate_turn_checkpoint(
    dir: &str,
    thread_id: &str,
    commit: &str,
    phase: &str,
) -> Result<(), String> {
    let message = run_git_env(dir, &["show", "-s", "--format=%B", commit], &[]).await?;
    let metadata: serde_json::Value =
        serde_json::from_str(&message).map_err(|_| "Invalid proposal revision")?;
    if metadata["type"] != "agentTurn"
        || metadata["threadId"] != thread_id
        || metadata["phase"] != phase
    {
        return Err("Proposal revision belongs to another thread or turn".into());
    }
    Ok(())
}

pub(super) async fn accept_proposal(
    app: &AppHandle,
    project: &str,
    source: &str,
    from: &str,
    to: &str,
) -> Result<(), String> {
    let _gate = RESTORE_GATE.lock().await;
    let _writes = super::fs::PROJECT_WRITES.lock().await;
    let project = super::fs::require_open_project(&app.state(), project)?;
    if project == source {
        return Err("These edits were already made in the main project.".into());
    }
    require_shared_repository(&project, source).await?;
    require_idle_checkout(app, &project, &project).await?;
    require_idle_checkout(app, &project, source).await?;
    let lock = repo_lock(Path::new(&project));
    let _guard = lock.lock().await;
    apply_proposal_delta(&project, from, to).await
}

async fn apply_proposal_delta(dir: &str, from: &str, to: &str) -> Result<(), String> {
    let current = write_working_tree_to_temp_index(dir, &TempIndexGuard::new()).await?;
    let expected = compute_working_tree_identity(dir, Some(&current)).await?;
    let target = apply_tree_delta(dir, from, to, &current, false)
        .await
        .map_err(|error| format!("Proposal conflicts with changes in the main project: {error}"))?;
    if target != current {
        install_tree(dir, "proposal", &expected, &target).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn checkpoint_revert_turn(
    app: AppHandle,
    project_path: String,
    thread_id: String,
    message_id: String,
    expected_working_tree: String,
) -> Result<RestoreCheckpointResult, String> {
    let _gate = RESTORE_GATE.lock().await;
    let _writes = super::fs::PROJECT_WRITES.lock().await;
    let project = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = app
        .state::<super::agent::AgentManagerState>()
        .get_store(&app)
        .await?;
    let thread = store
        .get_thread(&project, &thread_id)
        .await?
        .ok_or("Thread not found")?;
    let root = store.workspace_root(&project, &thread.summary)?;
    let dir = root.to_str().ok_or("Invalid checkout path")?;
    ensure_git_repo(dir).await?;
    require_shared_repository(&project, dir).await?;
    require_idle_checkout(&app, &project, dir).await?;
    let lock = repo_lock(&root);
    let _guard = lock.lock().await;
    let before_id = turn_checkpoint_id(&message_id, "before");
    let mut checkpoints = Vec::new();
    for phase in ["before", "after"] {
        let checkpoint = resolve_proposal_turn(
            dir,
            &thread_id,
            &turn_checkpoint_id(&message_id, phase),
            phase,
        )
        .await?;
        checkpoints.push(checkpoint);
    }
    let [before, after] = checkpoints.as_slice() else {
        return Err("Missing turn checkpoints".into());
    };
    let index = TempIndexGuard::new();
    let current = write_working_tree_to_temp_index(dir, &index).await?;
    require_preview(dir, &expected_working_tree, Some(&current)).await?;
    let messages = turn_messages(&thread, &message_id)?;
    let target = if messages
        .iter()
        .any(|message| message.provider_id == Some(super::agent::types::AgentProviderId::Codex))
    {
        let patches = recorded_edit_patches(&thread, &message_id, dir)?;
        invert_recorded_edits(dir, before, &current, &patches).await?
    } else {
        let attributed = attribute_text_edits(dir, before, after, messages.iter()).await?;
        reverse_tree_delta(dir, before, &attributed, &current).await?
    };
    install_tree(dir, &before_id, &expected_working_tree, &target).await
}

#[tauri::command]
pub async fn checkpoint_create_label(
    app: AppHandle,
    dir: String,
    name: String,
    checkpoint_id: String,
    message: Option<String>,
) -> Result<LabelInfo, String> {
    let (_, dir) = require_open_checkout(&app, &dir).await?;
    create_label(dir, name, checkpoint_id, message).await
}

async fn create_label(
    dir: String,
    name: String,
    checkpoint_id: String,
    message: Option<String>,
) -> Result<LabelInfo, String> {
    ensure_git_repo(&dir).await?;
    validate_ref_component(&name, "label name")?;
    let commit_oid = resolve_checkpoint_commit(&dir, &checkpoint_id).await?;
    let msg = message.unwrap_or_else(|| format!("Label {name}"));

    run_git_env(&dir, &["tag", "-a", &name, &commit_oid, "-m", &msg], &[]).await?;

    let created_at = run_git_env(&dir, &["show", "-s", "--format=%cI", &commit_oid], &[])
        .await
        .unwrap_or_default()
        .trim()
        .to_string();

    Ok(LabelInfo {
        name,
        commit_oid,
        message: msg,
        created_at,
    })
}

#[tauri::command]
pub async fn checkpoint_list_labels(app: AppHandle, dir: String) -> Result<Vec<LabelInfo>, String> {
    let (_, dir) = require_open_checkout(&app, &dir).await?;
    list_labels(dir).await
}

async fn list_labels(dir: String) -> Result<Vec<LabelInfo>, String> {
    ensure_git_repo(&dir).await?;
    let out = run_git_env(
        &dir,
        &[
            "for-each-ref",
            "--sort=-creatordate",
            "--format=%(refname:short)%09%(objectname)%09%(contents:subject)%09%(creatordate:iso8601-strict)",
            "refs/tags",
        ],
        &[],
    )
    .await?;

    let mut labels = Vec::new();
    for line in out.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = line.splitn(4, '\t').collect();
        if parts.len() < 4 {
            continue;
        }
        labels.push(LabelInfo {
            name: parts[0].to_string(),
            commit_oid: parts[1].to_string(),
            message: parts[2].to_string(),
            created_at: parts[3].to_string(),
        });
    }
    Ok(labels)
}

#[tauri::command]
pub async fn checkpoint_delete_label(
    app: AppHandle,
    dir: String,
    name: String,
) -> Result<(), String> {
    let (_, dir) = require_open_checkout(&app, &dir).await?;
    delete_label(dir, name).await
}

async fn delete_label(dir: String, name: String) -> Result<(), String> {
    ensure_git_repo(&dir).await?;
    validate_ref_component(&name, "label name")?;
    run_git_env(&dir, &["tag", "-d", &name], &[]).await?;
    Ok(())
}

fn validate_single_hunk_patch(patch: &str) -> Result<(), String> {
    if patch.trim().is_empty() {
        return Err("Patch cannot be empty".to_string());
    }
    if patch.contains("GIT binary patch") {
        return Err("Binary patches are not supported for single-hunk reverse".to_string());
    }
    let file_headers = patch
        .lines()
        .filter(|line| line.starts_with("diff --git "))
        .count();
    if file_headers > 1 {
        return Err("Patch must target a single file".to_string());
    }
    let hunk_headers = patch
        .lines()
        .filter(|line| line.starts_with("@@ ") && line.contains(" @@"))
        .count();
    if hunk_headers != 1 {
        return Err(format!(
            "Patch must contain exactly one hunk (found {hunk_headers})"
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn checkpoint_reverse_hunk(
    app: AppHandle,
    dir: String,
    patch: String,
    expected_working_tree: String,
) -> Result<(), String> {
    let _gate = RESTORE_GATE.lock().await;
    let _writes = super::fs::PROJECT_WRITES.lock().await;
    let (project, dir) = require_open_checkout(&app, &dir).await?;
    require_idle_checkout(&app, &project, &dir).await?;
    reverse_hunk(dir, patch, expected_working_tree).await
}

async fn reverse_hunk(
    dir: String,
    patch: String,
    expected_working_tree: String,
) -> Result<(), String> {
    let repo_root = ensure_git_repo(&dir).await?;
    validate_single_hunk_patch(&patch)?;
    let lock = repo_lock(&repo_root);
    let _guard = lock.lock().await;
    let index = TempIndexGuard::new();
    let current = write_working_tree_to_temp_index(&dir, &index).await?;
    require_preview(&dir, &expected_working_tree, Some(&current)).await?;
    let path = index.path_str();
    let env = [("GIT_INDEX_FILE", path.as_str())];
    run_git_stdin_env(&dir, &["apply", "--cached", "--reverse", "-"], &patch, &env)
        .await
        .map_err(|error| format!("Hunk conflicts with the current checkout: {error}"))?;
    let target = run_git_env(&dir, &["write-tree"], &env).await?;
    install_tree(&dir, "reviewed hunk", &expected_working_tree, target.trim()).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn setup_test_repo() -> PathBuf {
        let seq = TEMP_INDEX_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("orchestratex-cp-test-{}-{seq}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let run = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };

        run(&["init", "-b", "main"]);
        run(&["config", "user.name", "Test User"]);
        run(&["config", "user.email", "test@example.com"]);

        fs::write(dir.join(".gitignore"), "ignored.log\n").unwrap();
        fs::write(dir.join("main.tex"), "hello\nworld\n").unwrap();
        fs::write(dir.join("ignored.log"), "keep me\n").unwrap();

        run(&["add", ".gitignore", "main.tex"]);
        run(&["commit", "-m", "initial"]);

        dir
    }

    #[tokio::test]
    async fn proposal_applies_without_overwriting_unrelated_work_and_refuses_conflicts() {
        let dir = setup_test_repo();
        let root = dunce::canonicalize(&dir).unwrap();
        let path = root.join("main.tex");
        let checkout = root.to_str().unwrap();
        let original = "one\ntwo\nthree\n";
        fs::write(&path, original).unwrap();
        let from = write_working_tree_to_temp_index(checkout, &TempIndexGuard::new())
            .await
            .unwrap();
        fs::write(&path, "one\nproposal\nthree\n").unwrap();
        let to = write_working_tree_to_temp_index(checkout, &TempIndexGuard::new())
            .await
            .unwrap();
        fs::write(&path, "one\nconflict\nthree\n").unwrap();
        assert!(apply_proposal_delta(checkout, &from, &to)
            .await
            .unwrap_err()
            .contains("conflicts"));
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\nconflict\nthree\n");
        fs::write(&path, original).unwrap();
        fs::write(dir.join("unrelated.tex"), "keep").unwrap();
        apply_proposal_delta(checkout, &from, &to).await.unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "one\nproposal\nthree\n");
        assert_eq!(
            fs::read_to_string(dir.join("unrelated.tex")).unwrap(),
            "keep"
        );
        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn reverse_turn_preserves_another_writers_edits_and_refuses_conflicts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dunce::canonicalize(dir.path()).unwrap();
        let root = path.to_str().unwrap();
        run_git_env(root, &["init"], &[]).await.unwrap();
        let original = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";
        fs::write(path.join("main.tex"), original).unwrap();
        let before = write_working_tree_to_temp_index(root, &TempIndexGuard::new())
            .await
            .unwrap();
        let patch = recorded_edit_patch(
            root,
            "main.tex",
            "@@ -1,4 +1,4 @@\n one\n-two\n+agent\n three\n four\n",
        )
        .unwrap();

        fs::write(
            path.join("main.tex"),
            original.replace("two", "agent").replace("nine", "user"),
        )
        .unwrap();
        fs::write(path.join("another.tex"), "other thread").unwrap();
        let current = write_working_tree_to_temp_index(root, &TempIndexGuard::new())
            .await
            .unwrap();
        let target = invert_recorded_edits(root, &before, &current, std::slice::from_ref(&patch))
            .await
            .unwrap();
        let expected = compute_working_tree_identity(root, Some(&current))
            .await
            .unwrap();
        run_git_env(root, &["config", "user.name", "Test"], &[])
            .await
            .unwrap();
        run_git_env(root, &["config", "user.email", "test@example.com"], &[])
            .await
            .unwrap();
        install_tree(root, "turn", &expected, &target)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(path.join("main.tex")).unwrap(),
            original.replace("nine", "user")
        );
        assert_eq!(
            fs::read_to_string(path.join("another.tex")).unwrap(),
            "other thread"
        );

        let intervening = original.replace("two", "intervening edit");
        fs::write(path.join("main.tex"), &intervening).unwrap();
        let current = write_working_tree_to_temp_index(root, &TempIndexGuard::new())
            .await
            .unwrap();
        let error = invert_recorded_edits(root, &before, &current, &[patch])
            .await
            .unwrap_err();
        assert!(error.contains("conflicts"));
        assert_eq!(
            fs::read_to_string(path.join("main.tex")).unwrap(),
            intervening
        );
        assert!(recorded_edit_patch(root, "../secret.tex", "@@ -1 +1 @@\n-a\n+b\n").is_err());
    }

    #[tokio::test]
    async fn checkpoint_refs_are_local_to_each_git_checkout() {
        let project = setup_test_repo();
        let worktree = project.with_extension("worktree");
        let project_path = project.to_string_lossy().to_string();
        let worktree_path = worktree.to_string_lossy().to_string();
        run_git_env(
            &project_path,
            &["worktree", "add", "--detach", &worktree_path],
            &[],
        )
        .await
        .unwrap();

        create_checkpoint(project_path.clone(), Some("local".into()), None)
            .await
            .unwrap();
        require_shared_repository(&project_path, &worktree_path)
            .await
            .unwrap();
        create_checkpoint(worktree_path.clone(), Some("other".into()), None)
            .await
            .unwrap();
        let local = list_checkpoints(project_path.clone()).await.unwrap();
        let other = list_checkpoints(worktree_path.clone()).await.unwrap();
        assert_eq!(local.len(), 1);
        assert_eq!(local[0].id, "local");
        assert_eq!(other.len(), 1);
        assert_eq!(other[0].id, "other");
        assert!(diff_checkpoints(project_path.clone(), "other".into(), None)
            .await
            .is_err());

        run_git_env(&project_path, &["worktree", "remove", &worktree_path], &[])
            .await
            .unwrap();
        fs::remove_dir_all(project).unwrap();
    }

    #[tokio::test]
    async fn snapshot_diff_restore_preserves_index_head_and_ignored() {
        let dir = setup_test_repo();
        let dir_str = dir.to_string_lossy().to_string();

        // Modify tracked file, stage something else in real index, add untracked file
        fs::write(dir.join("main.tex"), "hello\nmodified\n").unwrap();
        fs::write(dir.join("staged.tex"), "staged content\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "staged.tex"])
            .current_dir(&dir)
            .output()
            .unwrap();
        fs::write(dir.join("untracked.tex"), "untracked before\n").unwrap();

        let head_before = run_git_env(&dir_str, &["rev-parse", "HEAD"], &[])
            .await
            .unwrap();
        let index_before = run_git_env(&dir_str, &["diff", "--cached", "--name-only"], &[])
            .await
            .unwrap();

        let _cp1 = create_checkpoint(dir_str.clone(), Some("turn-1".into()), None)
            .await
            .unwrap();

        // Real HEAD and real index must be untouched
        let head_after = run_git_env(&dir_str, &["rev-parse", "HEAD"], &[])
            .await
            .unwrap();
        let index_after = run_git_env(&dir_str, &["diff", "--cached", "--name-only"], &[])
            .await
            .unwrap();
        assert_eq!(head_before, head_after);
        assert_eq!(index_before, index_after);

        // Mutate working tree further
        fs::write(dir.join("main.tex"), "hello\nmutated\n").unwrap();
        fs::write(dir.join("new_untracked.tex"), "extra\n").unwrap();
        fs::write(dir.join("ignored.log"), "ignored updated\n").unwrap();

        // Diff against working tree
        let diff = diff_checkpoints(dir_str.clone(), "turn-1".into(), None)
            .await
            .unwrap();
        assert!(diff.diff_text.contains("new_untracked.tex"));
        assert!(diff.diff_text.contains("mutated"));

        // Stale working tree identity should be rejected
        let stale_err =
            restore_snapshot(dir_str.clone(), "turn-1".into(), "stale-identity".into()).await;
        assert!(stale_err.is_err());

        // Restore with current working tree identity
        let restored = restore_snapshot(dir_str.clone(), "turn-1".into(), diff.working_tree)
            .await
            .unwrap();
        assert_eq!(restored.restored_id, "turn-1");
        assert_eq!(
            fs::read_to_string(dir.join("main.tex")).unwrap(),
            "hello\nmodified\n"
        );
        assert!(!dir.join("new_untracked.tex").exists());
        assert!(dir.join("untracked.tex").exists());
        assert_eq!(
            fs::read_to_string(dir.join("ignored.log")).unwrap(),
            "ignored updated\n"
        );

        // Safety checkpoint can restore back to mutated state
        let _undo = restore_snapshot(
            dir_str.clone(),
            restored.safety_checkpoint.id.clone(),
            compute_working_tree_identity(&dir_str, None).await.unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("main.tex")).unwrap(),
            "hello\nmutated\n"
        );
        assert!(dir.join("new_untracked.tex").exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn labels_and_reverse_hunk_and_validation() {
        let dir = setup_test_repo();
        let dir_str = dir.to_string_lossy().to_string();

        let cp = create_checkpoint(dir_str.clone(), Some("v1".into()), Some("snap".into()))
            .await
            .unwrap();
        let label = create_label(
            dir_str.clone(),
            "submission-1".into(),
            cp.id.clone(),
            Some("Ready for review".into()),
        )
        .await
        .unwrap();
        assert_eq!(label.name, "submission-1");

        let labels = list_labels(dir_str.clone()).await.unwrap();
        assert_eq!(labels.len(), 1);

        delete_label(dir_str.clone(), "submission-1".into())
            .await
            .unwrap();
        assert!(list_labels(dir_str.clone()).await.unwrap().is_empty());

        // Unsafe ref validation
        assert!(
            create_checkpoint(dir_str.clone(), Some("../bad".into()), None)
                .await
                .is_err()
        );

        // Reverse hunk guarded by git apply --check
        fs::write(dir.join("main.tex"), "hello\nchanged\n").unwrap();
        let patch = run_git_env(&dir_str, &["diff", "main.tex"], &[])
            .await
            .unwrap();
        reverse_hunk(
            dir_str.clone(),
            patch,
            compute_working_tree_identity(&dir_str, None).await.unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("main.tex")).unwrap(),
            "hello\nworld\n"
        );

        // Invalid patch fails check without modifying files
        assert!(reverse_hunk(
            dir_str.clone(),
            "not a patch".into(),
            compute_working_tree_identity(&dir_str, None).await.unwrap()
        )
        .await
        .is_err());

        // Multi-hunk patch is rejected
        let multi_hunk = "diff --git a/main.tex b/main.tex\n--- a/main.tex\n+++ b/main.tex\n@@ -1,1 +1,1 @@\n-a\n+b\n@@ -5,1 +5,1 @@\n-c\n+d\n";
        assert!(reverse_hunk(
            dir_str.clone(),
            multi_hunk.into(),
            compute_working_tree_identity(&dir_str, None).await.unwrap()
        )
        .await
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn external_edit_stale_preview_and_tracked_ignored_and_restore_guard() {
        let dir = setup_test_repo();
        let dir_str = dir.to_string_lossy().to_string();

        // Force-add a tracked ignored file
        fs::write(dir.join("tracked.log"), "tracked ignored\n").unwrap();
        fs::write(dir.join(".gitignore"), "ignored.log\ntracked.log\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "-f", "tracked.log"])
            .current_dir(&dir)
            .output()
            .unwrap();
        std::process::Command::new("git")
            .args(["commit", "-m", "add tracked ignored"])
            .current_dir(&dir)
            .output()
            .unwrap();

        let cp1 = create_checkpoint(dir_str.clone(), Some("base".into()), None)
            .await
            .unwrap();
        // Tracked ignored file must be in the checkpoint tree
        let ls_out = run_git_env(
            &dir_str,
            &["ls-tree", "-r", "--name-only", &cp1.tree_oid],
            &[],
        )
        .await
        .unwrap();
        assert!(ls_out.lines().any(|l| l == "tracked.log"));

        // Mutate main.tex and generate diff
        fs::write(dir.join("main.tex"), "hello\nedit1\n").unwrap();
        let diff = diff_checkpoints(dir_str.clone(), "base".into(), None)
            .await
            .unwrap();

        // External edit happens after diff was generated
        fs::write(dir.join("main.tex"), "hello\nexternal edit\n").unwrap();
        let stale_res = restore_snapshot(dir_str.clone(), "base".into(), diff.working_tree).await;
        assert!(stale_res.is_err());

        // Now test restore guard: if target checkpoint has a path that is currently an ignored file
        fs::write(dir.join("conflict.log"), "from cp\n").unwrap();
        std::process::Command::new("git")
            .args(["add", "-f", "conflict.log"])
            .current_dir(&dir)
            .output()
            .unwrap();
        let _cp_with_conflict =
            create_checkpoint(dir_str.clone(), Some("with-conflict".into()), None)
                .await
                .unwrap();
        std::process::Command::new("git")
            .args(["rm", "--cached", "conflict.log"])
            .current_dir(&dir)
            .output()
            .unwrap();
        fs::write(
            dir.join(".gitignore"),
            "ignored.log\ntracked.log\nconflict.log\n",
        )
        .unwrap();
        fs::write(dir.join("conflict.log"), "local ignored must survive\n").unwrap();

        let before_cps = list_checkpoints(dir_str.clone()).await.unwrap().len();
        let restore_err = restore_snapshot(
            dir_str.clone(),
            "with-conflict".into(),
            compute_working_tree_identity(&dir_str, None).await.unwrap(),
        )
        .await;
        assert!(restore_err.is_err());
        assert_eq!(
            fs::read_to_string(dir.join("conflict.log")).unwrap(),
            "local ignored must survive\n"
        );
        // Safety checkpoint was still created and is reachable
        let after_cps = list_checkpoints(dir_str).await.unwrap().len();
        assert_eq!(after_cps, before_cps + 1);

        let _ = fs::remove_dir_all(&dir);
    }
}
