use super::util::{approval_dialog, command};
use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind};

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GitConfirmation {
    MergeWorktree {
        source_branch: String,
        target_branch: String,
    },
    OpenPullRequest {
        branch: String,
    },
}

#[tauri::command]
pub async fn confirm_git_action(
    app: tauri::AppHandle,
    action: GitConfirmation,
) -> Result<bool, String> {
    let (title, prompt, kind) = match action {
        GitConfirmation::MergeWorktree {
            source_branch,
            target_branch,
        } => (
            "Apply changes to main project",
            format!("Apply the reviewed changes from {source_branch} to {target_branch}?"),
            MessageDialogKind::Warning,
        ),
        GitConfirmation::OpenPullRequest { branch } => (
            "Open pull request",
            format!("Push {branch} and open a pull request?"),
            MessageDialogKind::Info,
        ),
    };
    let dialog = approval_dialog(&app, &prompt, &[])?
        .title(title)
        .kind(kind)
        .buttons(MessageDialogButtons::YesNo);
    tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .map_err(|error| error.to_string())
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GhStatus {
    pub installed: bool,
    pub authenticated: bool,
    pub username: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GhRepoResult {
    pub url: String,
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitFileChange {
    pub path: String,
    #[serde(rename = "originalPath", skip_serializing_if = "Option::is_none")]
    pub original_path: Option<String>,
    pub status: String,
    pub staged: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitStatus {
    pub branch: String,
    pub remote: Option<String>,
    pub ahead: i32,
    pub behind: i32,
    #[serde(rename = "hasUpstream")]
    pub has_upstream: bool,
    #[serde(rename = "hasCommits")]
    pub has_commits: bool,
    pub changes: Vec<GitFileChange>,
    #[serde(rename = "isRepo")]
    pub is_repo: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct GitLogEntry {
    pub hash: String,
    #[serde(rename = "shortHash")]
    pub short_hash: String,
    pub message: String,
    pub author: String,
    pub date: String,
}

pub(super) fn checkout_git_command(cwd: &str) -> tokio::process::Command {
    let mut git = command("git");
    // Never discover a repository above the selected checkout.
    if let Some(parent) = std::path::Path::new(cwd).parent() {
        git.env("GIT_CEILING_DIRECTORIES", parent);
    }
    git
}

async fn run_git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let output = checkout_git_command(cwd)
        .args(args)
        .current_dir(cwd)
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).to_string())
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchPullRequest {
    pub number: u64,
    pub title: String,
    pub state: String,
    pub url: String,
    pub is_draft: bool,
}

#[tauri::command]
pub async fn git_branch_pull_request(
    app: tauri::AppHandle,
    dir: String,
    branch: Option<String>,
) -> Result<Option<GitBranchPullRequest>, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    run_git(&dir, &["rev-parse", "--show-toplevel"]).await?;
    let branch = match branch {
        Some(branch) => branch,
        None => run_git(&dir, &["branch", "--show-current"])
            .await?
            .trim()
            .to_owned(),
    };
    if branch.is_empty() || branch.starts_with('-') {
        return Err("A valid branch is required".to_string());
    }
    run_git(&dir, &["check-ref-format", "--branch", &branch]).await?;
    let output = match command("gh")
        .args([
            "pr",
            "view",
            "--json",
            "number,title,state,url,isDraft",
            "--",
            &branch,
        ])
        .current_dir(&dir)
        .output()
        .await
    {
        Ok(output) => output,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err("GitHub CLI (gh) is required to check pull requests".into());
        }
        Err(error) => return Err(error.to_string()),
    };
    if !output.status.success() {
        let error = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        if error.starts_with("no pull requests found for branch ") {
            return Ok(None);
        }
        return Err(if error.is_empty() {
            "gh pr view failed".to_string()
        } else {
            error
        });
    }
    serde_json::from_slice(&output.stdout)
        .map(Some)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn git_open_branch_pull_request(
    app: tauri::AppHandle,
    dir: String,
) -> Result<String, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let branch = run_git(&dir, &["branch", "--show-current"]).await?;
    let branch = branch.trim();
    if branch.is_empty() || branch.starts_with('-') {
        return Err("Check out a branch before opening a pull request".to_string());
    }
    let existing =
        git_branch_pull_request(app.clone(), dir.clone(), Some(branch.to_string())).await?;
    git_push(app, dir.clone()).await?;
    if let Some(pr) = existing {
        if pr.state == "OPEN" {
            return Ok(pr.url);
        }
    }
    let output = command("gh")
        .args(["pr", "create", "--fill", &format!("--head={branch}")])
        .current_dir(&dir)
        .output()
        .await
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutHeads {
    project: String,
    copy: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutMergePreview {
    heads: CheckoutHeads,
    diff: String,
}

async fn require_merge_checkouts(
    app: &tauri::AppHandle,
    dir: &str,
    workspace: &str,
) -> Result<(String, String), String> {
    let (project, dir) = super::checkpoints::require_open_checkout(app, dir).await?;
    let (workspace_project, workspace) =
        super::checkpoints::require_open_checkout(app, workspace).await?;
    if project != dir || project != workspace_project || dir == workspace {
        return Err("Select the main project and one of its separate copies.".into());
    }
    let store = app
        .state::<super::agent::AgentManagerState>()
        .get_store(app)
        .await?;
    if store.list_threads(&project).await?.iter().any(|thread| {
        matches!(
            thread.status.as_str(),
            "starting" | "running" | "waiting_input" | "retry"
        ) && (thread.effective_workspace_path() == dir
            || thread.effective_workspace_path() == workspace)
    }) {
        return Err("Wait for active agent turns to finish before applying changes.".into());
    }
    Ok((dir, workspace))
}

#[tauri::command]
pub async fn git_preview_thread_worktree(
    app: tauri::AppHandle,
    dir: String,
    workspace: String,
    target_branch: String,
) -> Result<CheckoutMergePreview, String> {
    let (dir, workspace) = require_merge_checkouts(&app, &dir, &workspace).await?;
    preview_thread_worktree(&dir, &workspace, &target_branch).await
}

#[tauri::command]
pub async fn git_merge_thread_worktree(
    app: tauri::AppHandle,
    dir: String,
    workspace: String,
    target_branch: String,
    heads: CheckoutHeads,
) -> Result<bool, String> {
    let (dir, workspace) = require_merge_checkouts(&app, &dir, &workspace).await?;
    let source_branch = run_git(&workspace, &["branch", "--show-current"]).await?;
    if !confirm_git_action(
        app.clone(),
        GitConfirmation::MergeWorktree {
            source_branch: source_branch.trim().into(),
            target_branch: target_branch.clone(),
        },
    )
    .await?
    {
        return Ok(false);
    }
    let state = app.state::<super::agent::AgentManagerState>();
    let _lifecycle = state.lifecycle.write().await;
    let (dir, workspace) = require_merge_checkouts(&app, &dir, &workspace).await?;
    merge_thread_worktree(&dir, &workspace, &target_branch, &heads).await?;
    Ok(true)
}

async fn merge_heads(
    dir: &str,
    workspace: &str,
    target_branch: &str,
) -> Result<CheckoutHeads, String> {
    let current_branch = run_git(dir, &["branch", "--show-current"]).await?;
    if target_branch.is_empty() || current_branch.trim() != target_branch {
        return Err("The main project branch changed. Review it before applying changes.".into());
    }
    let branch = run_git(workspace, &["branch", "--show-current"]).await?;
    if !branch.trim().starts_with("orchestratex/") {
        return Err("Select an OrchestraTeX separate copy.".into());
    }
    for checkout in [dir, workspace] {
        let status = run_git(
            checkout,
            &["status", "--porcelain", "--untracked-files=all"],
        )
        .await?;
        if !status.trim().is_empty() {
            return Err(
                "Commit or review pending changes in both folders before applying changes.".into(),
            );
        }
    }
    for state in [
        "MERGE_HEAD",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
        "REBASE_HEAD",
    ] {
        if run_git(dir, &["rev-parse", "--quiet", "--verify", state])
            .await
            .is_ok()
        {
            return Err("Finish the current Git operation first.".into());
        }
    }
    Ok(CheckoutHeads {
        project: run_git(dir, &["rev-parse", "HEAD"]).await?.trim().into(),
        copy: run_git(workspace, &["rev-parse", "HEAD"])
            .await?
            .trim()
            .into(),
    })
}

async fn merged_tree(dir: &str, heads: &CheckoutHeads) -> Result<String, String> {
    let output = checkout_git_command(dir)
        .current_dir(dir)
        .args(["merge-tree", "--write-tree", &heads.project, &heads.copy])
        .output()
        .await
        .map_err(|error| error.to_string())?;
    match output.status.code() {
        Some(0) => Ok(String::from_utf8_lossy(&output.stdout).trim().into()),
        Some(1) => {
            Err("The changes conflict with the main project. No changes were applied.".into())
        }
        _ => Err(format!(
            "Could not preview changes: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )),
    }
}

async fn preview_thread_worktree(
    dir: &str,
    workspace: &str,
    target_branch: &str,
) -> Result<CheckoutMergePreview, String> {
    let heads = merge_heads(dir, workspace, target_branch).await?;
    let tree = merged_tree(dir, &heads).await?;
    let diff = run_git(
        dir,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            &heads.project,
            &tree,
            "--",
        ],
    )
    .await?;
    Ok(CheckoutMergePreview { heads, diff })
}

async fn merge_thread_worktree(
    dir: &str,
    workspace: &str,
    target_branch: &str,
    reviewed: &CheckoutHeads,
) -> Result<(), String> {
    let heads = merge_heads(dir, workspace, target_branch).await?;
    if &heads != reviewed {
        return Err("The main project or separate copy changed. Open a new preview.".into());
    }
    merged_tree(dir, &heads).await?;
    match run_git(
        dir,
        &[
            "merge",
            "--no-edit",
            "--no-overwrite-ignore",
            "--",
            &heads.copy,
        ],
    )
    .await
    {
        Ok(_) => Ok(()),
        Err(error) => {
            if run_git(dir, &["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])
                .await
                .is_ok()
            {
                run_git(dir, &["merge", "--abort"])
                    .await
                    .map_err(|abort_error| {
                        format!("Merge failed: {error}. Could not abort: {abort_error}")
                    })?;
            }
            Err(error)
        }
    }
}

/// Parse `git status --porcelain=v1 -z` output into `GitFileChange` entries.
/// Preserves literal paths (spaces, tabs, Unicode, trailing spaces, arrows)
/// and consumes the second NUL-terminated original path record for renames/copies.
fn parse_porcelain_v1_z(output: &str) -> Vec<GitFileChange> {
    let mut changes = Vec::new();
    let mut parts = output.split('\0');

    while let Some(record) = parts.next() {
        if record.len() < 4 {
            continue;
        }
        let bytes = record.as_bytes();
        if bytes[2] != b' ' {
            continue;
        }

        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let path = record[3..].to_string();

        let original_path = if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            parts.next().map(str::to_owned)
        } else {
            None
        };

        let status_label = |code: char| -> String {
            match code {
                'M' => "modified",
                'A' => "added",
                'D' => "deleted",
                'R' => "renamed",
                '?' => "untracked",
                _ => "modified",
            }
            .to_string()
        };

        if x == '?' && y == '?' {
            changes.push(GitFileChange {
                path,
                original_path: None,
                status: "untracked".to_string(),
                staged: false,
            });
            continue;
        }

        // Unmerged / conflict entries (DD, AU, UD, UA, DU, AA, UU) are represented once as unstaged conflicts.
        let is_conflict = matches!(
            (x, y),
            ('D', 'D')
                | ('A', 'U')
                | ('U', 'D')
                | ('U', 'A')
                | ('D', 'U')
                | ('A', 'A')
                | ('U', 'U')
        );
        if is_conflict {
            changes.push(GitFileChange {
                path,
                original_path: None,
                status: "conflict".to_string(),
                staged: false,
            });
            continue;
        }

        if x != ' ' && x != '?' {
            changes.push(GitFileChange {
                path: path.clone(),
                original_path: if x == 'R' {
                    original_path.clone()
                } else {
                    None
                },
                status: status_label(x),
                staged: true,
            });
        }

        if y != ' ' && y != '?' {
            changes.push(GitFileChange {
                path,
                original_path: if y == 'R' { original_path } else { None },
                status: status_label(y),
                staged: false,
            });
        }
    }

    changes
}

#[tauri::command]
pub async fn git_status(app: tauri::AppHandle, dir: String) -> Result<GitStatus, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let git_dir = std::path::Path::new(&dir).join(".git");
    if !git_dir.exists() {
        return Ok(GitStatus {
            branch: String::new(),
            remote: None,
            ahead: 0,
            behind: 0,
            has_upstream: false,
            has_commits: false,
            changes: Vec::new(),
            is_repo: false,
        });
    }

    let dir_ref = &dir;

    // Check if repo has any commits
    let has_commits = run_git(dir_ref, &["rev-parse", "HEAD"]).await.is_ok();

    let (branch_result, status_result, remote_result, upstream_result, ahead_behind_result) = tokio::join!(
        async {
            if has_commits {
                run_git(dir_ref, &["rev-parse", "--abbrev-ref", "HEAD"]).await
            } else {
                // No commits yet - get branch from symbolic-ref or default to "main"
                run_git(dir_ref, &["symbolic-ref", "--short", "HEAD"])
                    .await
                    .or_else(|_| Ok("main".to_string()))
            }
        },
        run_git(dir_ref, &["status", "--porcelain=v1", "-z"]),
        run_git(dir_ref, &["remote"]),
        async {
            if has_commits {
                run_git(
                    dir_ref,
                    &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
                )
                .await
            } else {
                Err("no commits".to_string())
            }
        },
        async {
            if has_commits {
                run_git(
                    dir_ref,
                    &["rev-list", "--left-right", "--count", "HEAD...@{u}"],
                )
                .await
            } else {
                Ok("0\t0".to_string())
            }
        }
    );

    let branch = branch_result
        .unwrap_or_else(|_| "main".to_string())
        .trim()
        .to_string();
    let status_output = status_result.unwrap_or_default();
    let has_upstream = upstream_result.is_ok();

    let changes = parse_porcelain_v1_z(&status_output);

    let remote = remote_result
        .ok()
        .and_then(|r| r.lines().next().map(|s| s.to_string()));

    let remote_url = if let Some(ref name) = remote {
        run_git(dir_ref, &["remote", "get-url", name])
            .await
            .ok()
            .map(|u| u.trim().to_string())
    } else {
        None
    };

    let (ahead, behind) = ahead_behind_result
        .ok()
        .and_then(|output| {
            let parts: Vec<&str> = output.trim().split('\t').collect();
            if parts.len() == 2 {
                Some((parts[0].parse().unwrap_or(0), parts[1].parse().unwrap_or(0)))
            } else {
                None
            }
        })
        .unwrap_or((0, 0));

    Ok(GitStatus {
        branch,
        remote: remote_url,
        ahead,
        behind,
        has_upstream,
        has_commits,
        changes,
        is_repo: true,
    })
}

#[tauri::command]
pub async fn git_log(
    app: tauri::AppHandle,
    dir: String,
    limit: Option<i32>,
) -> Result<Vec<GitLogEntry>, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let limit = limit.unwrap_or(20);
    let format = "%H%n%h%n%s%n%an%n%cI%n---";

    let output = match run_git(
        &dir,
        &[
            "log",
            &format!("-{}", limit),
            &format!("--format={}", format),
        ],
    )
    .await
    {
        Ok(out) => out,
        Err(e) if e.contains("does not have any commits") => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };

    let mut entries = Vec::new();
    for part in output.split("---\n").filter(|s| !s.is_empty()) {
        let lines: Vec<&str> = part.trim().lines().collect();
        if lines.len() >= 5 {
            entries.push(GitLogEntry {
                hash: lines[0].to_string(),
                short_hash: lines[1].to_string(),
                message: lines[2].to_string(),
                author: lines[3].to_string(),
                date: lines[4].to_string(),
            });
        }
    }

    Ok(entries)
}

#[tauri::command]
pub async fn git_graph(
    app: tauri::AppHandle,
    dir: String,
    limit: Option<i32>,
) -> Result<Vec<String>, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let limit = limit.unwrap_or(40).clamp(1, 200);
    let limit_arg = format!("-{}", limit);

    let output = match run_git(
        &dir,
        &[
            "log",
            limit_arg.as_str(),
            "--graph",
            "--decorate",
            "--oneline",
            "--all",
            "--no-color",
        ],
    )
    .await
    {
        Ok(out) => out,
        Err(e) if e.contains("does not have any commits") || e.contains("bad default revision") => {
            return Ok(Vec::new())
        }
        Err(e) => return Err(e),
    };

    Ok(output
        .lines()
        .map(|line| line.trim_end().to_string())
        .filter(|line| !line.is_empty())
        .collect())
}

#[tauri::command]
pub async fn git_diff(
    app: tauri::AppHandle,
    dir: String,
    file: Option<String>,
    staged: Option<bool>,
) -> Result<String, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let mut args = vec!["-c", "core.quotepath=false", "--literal-pathspecs", "diff"];
    if staged.unwrap_or(false) {
        args.push("--staged");
    }
    if let Some(ref f) = file {
        args.push("--");
        args.push(f);
    }
    run_git(&dir, &args).await
}

#[tauri::command]
pub async fn git_commit_diff(
    app: tauri::AppHandle,
    dir: String,
    hash: String,
) -> Result<String, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let trimmed = hash.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || !trimmed.chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err("Invalid commit hash".to_string());
    }
    run_git(
        &dir,
        &[
            "-c",
            "core.quotepath=false",
            "show",
            "--first-parent",
            "-m",
            "--format=",
            "--patch",
            "--no-color",
            trimmed,
        ],
    )
    .await
}

#[tauri::command]
pub async fn git_discard_all(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    // Restore all tracked modified/deleted files
    run_git(&dir, &["checkout", "--", "."]).await?;
    // Remove all untracked files and directories
    run_git(&dir, &["clean", "-fd"]).await?;
    Ok(())
}

#[tauri::command]
pub async fn git_discard_file(
    app: tauri::AppHandle,
    dir: String,
    file: String,
) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let relative = std::path::Path::new(&file);
    if !relative
        .components()
        .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err("A project-relative file is required".into());
    }
    // Check if it's an untracked file by looking at git status
    let status = run_git(
        &dir,
        &["--literal-pathspecs", "status", "--porcelain", "--", &file],
    )
    .await?;
    if status.starts_with("??") {
        // Untracked file: delete it
        let path = std::path::Path::new(&dir).join(&file);
        super::fs::delete_path_inner(&dir, path.to_str().ok_or("Invalid file path")?).await?;
    } else {
        // Tracked file: restore it
        run_git(&dir, &["--literal-pathspecs", "checkout", "--", &file]).await?;
    }
    Ok(())
}

#[tauri::command]
pub async fn git_unstage(
    app: tauri::AppHandle,
    dir: String,
    files: Vec<String>,
) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let mut args = vec!["--literal-pathspecs", "reset", "HEAD", "--"];
    let file_refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
    args.extend(file_refs);
    run_git(&dir, &args).await?;
    Ok(())
}

#[tauri::command]
pub async fn git_add(app: tauri::AppHandle, dir: String, files: Vec<String>) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let mut args = vec!["--literal-pathspecs", "add", "--"];
    let file_refs: Vec<&str> = files.iter().map(|s| s.as_str()).collect();
    args.extend(file_refs);
    run_git(&dir, &args).await?;
    Ok(())
}

#[tauri::command]
pub async fn git_commit(
    app: tauri::AppHandle,
    dir: String,
    message: String,
) -> Result<String, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    run_git(&dir, &["commit", "-m", &message]).await?;
    run_git(&dir, &["rev-parse", "--short", "HEAD"])
        .await
        .map(|s| s.trim().to_string())
}

#[tauri::command]
pub async fn git_push(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let has_commits = run_git(&dir, &["rev-parse", "--verify", "HEAD"])
        .await
        .is_ok();
    if !has_commits {
        return Err("No commits to push".to_string());
    }

    if run_git(&dir, &["remote", "get-url", "origin"])
        .await
        .is_err()
    {
        return Err("No remote named 'origin'. Add or publish a remote first.".to_string());
    }

    let branch = run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .await?
        .trim()
        .to_string();

    if branch == "HEAD" {
        return Err("Cannot push from detached HEAD".to_string());
    }

    let has_upstream = run_git(
        &dir,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .await
    .is_ok();

    if has_upstream {
        run_git(&dir, &["push"]).await?;
    } else {
        run_git(&dir, &["push", "-u", "--", "origin", &branch]).await?;
    }

    Ok(())
}

#[tauri::command]
pub async fn git_fetch(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    let remotes = run_git(&dir, &["remote"]).await?;
    if remotes.lines().all(|line| line.trim().is_empty()) {
        return Ok(());
    }

    run_git(&dir, &["fetch", "--all", "--prune"]).await?;
    Ok(())
}

#[tauri::command]
pub async fn git_pull(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    if run_git(&dir, &["remote", "get-url", "origin"])
        .await
        .is_err()
    {
        return Err("No remote named 'origin'. Add or publish a remote first.".to_string());
    }

    let branch = if run_git(&dir, &["rev-parse", "--verify", "HEAD"])
        .await
        .is_ok()
    {
        run_git(&dir, &["rev-parse", "--abbrev-ref", "HEAD"])
            .await?
            .trim()
            .to_string()
    } else {
        run_git(&dir, &["symbolic-ref", "--short", "HEAD"])
            .await
            .unwrap_or_else(|_| "main".to_string())
            .trim()
            .to_string()
    };

    if branch == "HEAD" {
        return Err("Cannot pull from detached HEAD".to_string());
    }

    let has_upstream = run_git(
        &dir,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
    )
    .await
    .is_ok();

    if has_upstream {
        run_git(&dir, &["pull"]).await?;
    } else {
        run_git(&dir, &["pull", "-u", "--", "origin", &branch]).await?;
    }

    Ok(())
}

// Built-in .gitignore content from https://github.com/github/gitignore/blob/main/TeX.gitignore
const TEX_GITIGNORE: &str = r#"## Core latex/pdflatex auxiliary files:
*.aux
*.lof
*.log
*.lot
*.fls
*.out
*.toc
*.fmt
*.fot
*.cb
*.cb2
.*.lb

## Intermediate documents:
*.dvi
*.xdv
*-converted-to.*

## Generated if empty string is given at "Please type another file name for output:"
.pdf

## Bibliography auxiliary files (bibtex/biblatex/biber):
*.bbl
*.bbl-SAVE-ERROR
*.bcf
*.bcf-SAVE-ERROR
*.blg
*-blx.aux
*-blx.bib
*.run.xml

## Build tool auxiliary files:
*.fdb_latexmk
*.synctex
*.synctex(busy)
*.synctex.gz
*.synctex.gz(busy)
*.pdfsync
*.rubbercache
rubber.cache

## Build tool directories for auxiliary files
latex.out/

## Auxiliary and intermediate files from other packages:
*.alg
*.loa
acs-*.bib
*.thm
*.atfi
*.nav
*.pre
*.snm
*.vrb
*.soc
*.loc
*.cut
*.cpt
*.spl
*.ent
*.lox
*.mf
*.mp
*.t[1-9]
*.t[1-9][0-9]
*.tfm
*.end
*.?end
*.[1-9]
*.[1-9][0-9]
*.[1-9][0-9][0-9]
*.[1-9]R
*.[1-9][0-9]R
*.[1-9][0-9][0-9]R
*.eledsec[1-9]
*.eledsec[1-9]R
*.eledsec[1-9][0-9]
*.eledsec[1-9][0-9]R
*.eledsec[1-9][0-9][0-9]
*.eledsec[1-9][0-9][0-9]R
*.acn
*.acr
*.glg
*.glg-abr
*.glo
*.glo-abr
*.gls
*.gls-abr
*.glsdefs
*.lzo
*.lzs
*.slg
*.slo
*.sls
*.gnuplot
*.table
*-gnuplottex-*
*.gaux
*.glog
*.gtex
*.4ct
*.4tc
*.idv
*.lg
*.trc
*.xref
*.hd
*.brf
*-concordance.tex
*-tikzDictionary
*.lol
*.ltjruby
*.idx
*.ilg
*.ind
*.maf
*.mlf
*.mlt
*.mtc[0-9]*
*.slf[0-9]*
*.slt[0-9]*
*.stc[0-9]*
_minted*
*.data.minted
*.pyg
*.mw
*.newpax
*.nlg
*.nlo
*.nls
*.pax
*.pdfpc
*.sagetex.sage
*.sagetex.py
*.sagetex.scmd
*.wrt
*.spell.bad
*.spell.txt
svg-inkscape/
*.sout
*.sympy
sympy-plots-for-*.tex/
*.upa
*.upb
*.pytxcode
pythontex-files-*/
*.listing
*.loe
*.dpth
*.md5
*.auxlock
*.ptc
*.tdo
*.hst
*.ver
*.lod
*.xcp
*.xmpi
*.xdy
*.xyc
*.xyd
*.ttt
*.fff
TSWLatexianTemp*

## Editors:
*.bak
*.sav
*.bak[0-9]*
.texpadtmp
*.lyx~
*.backup
.*.swp
*~[0-9]*
*.tps
./auto/*
*.el
*-tags.tex
*.sta
*.lpz
*.xwm

## OS files
.DS_Store
Thumbs.db
"#;

#[tauri::command]
pub async fn git_init(app: tauri::AppHandle, dir: String) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    run_git(&dir, &["init"]).await?;

    // Create a .gitignore file for LaTeX projects
    let gitignore_path = std::path::Path::new(&dir).join(".gitignore");
    use tokio::io::AsyncWriteExt;
    match tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(gitignore_path)
        .await
    {
        Ok(mut file) => {
            file.write_all(TEX_GITIGNORE.as_bytes())
                .await
                .map_err(|e| e.to_string())?;
            file.flush().await.map_err(|e| e.to_string())?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(format!("Failed to create .gitignore: {error}")),
    }

    Ok(())
}

#[tauri::command]
pub async fn git_clone(app: tauri::AppHandle, url: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let url = url.trim();
    if url.is_empty() || url.starts_with('-') {
        return Err("Invalid Git URL".into());
    }
    if url
        .get(..5)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("file:"))
    {
        return Err("Local file URLs are unavailable for cloning. Enter a remote Git URL.".into());
    }
    let dialog_app = app.clone();
    let Some(directory) = tokio::task::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("Choose a location for the cloned project")
            .blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    let directory = directory.into_path().map_err(|e| e.to_string())?;
    let parent = dunce::canonicalize(directory.parent().ok_or("Invalid clone directory")?)
        .map_err(|e| e.to_string())?;
    let directory = parent.join(directory.file_name().ok_or("Invalid clone directory")?);
    super::fs::validate_project_root(&app, &directory).await?;
    if tokio::fs::symlink_metadata(&directory)
        .await
        .is_ok_and(|meta| !meta.is_dir())
    {
        return Err("The clone destination must be a directory".into());
    }

    let output = command("git")
        .env("GIT_ALLOW_PROTOCOL", "https:http:ssh:git")
        .args(["clone", "--", url])
        .arg(&directory)
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).into_owned());
    }
    let directory = dunce::canonicalize(directory).map_err(|e| e.to_string())?;
    super::fs::remember_project(&app, &directory).await?;
    Ok(Some(directory.to_string_lossy().into_owned()))
}

#[tauri::command]
pub async fn git_add_remote(
    app: tauri::AppHandle,
    dir: String,
    name: String,
    url: String,
) -> Result<(), String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    run_git(&dir, &["remote", "add", "--", &name, &url]).await?;
    Ok(())
}

// ── GitHub CLI helpers ──────────────────────────────────────────────

async fn run_gh(args: &[&str]) -> Result<String, String> {
    let output = command("gh")
        .args(args)
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).to_string())
    }
}

async fn run_gh_in(cwd: &str, args: &[&str]) -> Result<String, String> {
    let output = command("gh")
        .args(args)
        .current_dir(cwd)
        .output()
        .await
        .map_err(|e| e.to_string())?;

    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).to_string())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).to_string())
    }
}

const GH_AUTH_LOGIN_COMMAND: &str =
    "gh auth login --web --git-protocol https --hostname github.com";
const GH_AUTH_LOGIN_ARGS: [&str; 7] = [
    "auth",
    "login",
    "--web",
    "--git-protocol",
    "https",
    "--hostname",
    "github.com",
];
const GH_AUTH_LOGIN_WINDOWS_ARGS: [&str; 6] =
    ["/c", "start", "", "cmd", "/c", GH_AUTH_LOGIN_COMMAND];
const GH_AUTH_LOGIN_MACOS_OSASCRIPT_ARGS: [&str; 4] = [
    "-e",
    "tell application \"Terminal\" to activate",
    "-e",
    "tell application \"Terminal\" to do script \"gh auth login --web --git-protocol https --hostname github.com\"",
];

// In normal single-target builds (e.g. Windows CI/local builds), only one variant is
// constructed by `cfg(...)` branches. The other variants are exercised by cross-platform
// unit tests and other target builds.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GhAuthLoginPlatform {
    Windows,
    MacOs,
    Unix,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct GhAuthLoginLaunchPlan {
    program: &'static str,
    args: &'static [&'static str],
    hide_outer_window: bool,
}

fn gh_auth_login_launch_plan(platform: GhAuthLoginPlatform) -> GhAuthLoginLaunchPlan {
    match platform {
        GhAuthLoginPlatform::Windows => GhAuthLoginLaunchPlan {
            program: "cmd",
            args: &GH_AUTH_LOGIN_WINDOWS_ARGS,
            hide_outer_window: true,
        },
        GhAuthLoginPlatform::MacOs => GhAuthLoginLaunchPlan {
            program: "osascript",
            args: &GH_AUTH_LOGIN_MACOS_OSASCRIPT_ARGS,
            hide_outer_window: false,
        },
        GhAuthLoginPlatform::Unix => GhAuthLoginLaunchPlan {
            program: "gh",
            args: &GH_AUTH_LOGIN_ARGS,
            hide_outer_window: false,
        },
    }
}

#[tauri::command]
pub async fn gh_check() -> Result<GhStatus, String> {
    // Check if gh is installed
    let installed = run_gh(&["--version"]).await.is_ok();
    if !installed {
        return Ok(GhStatus {
            installed: false,
            authenticated: false,
            username: String::new(),
        });
    }

    // Only check the active account on github.com.
    // `gh auth status` without `--active` returns exit code 1 if *any* saved account is stale,
    // which can incorrectly look unauthenticated in apps.
    let output = command("gh")
        .args(["auth", "status", "--hostname", "github.com", "--active"])
        .output()
        .await
        .map_err(|e| e.to_string())?;

    let authenticated = output.status.success();
    let combined_output = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let username = combined_output
        .lines()
        .find_map(|line| {
            if let Some(pos) = line.find("account ") {
                let rest = &line[pos + 8..];
                Some(rest.split_whitespace().next().unwrap_or("").to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();

    Ok(GhStatus {
        installed: true,
        authenticated,
        username,
    })
}

#[tauri::command]
pub async fn gh_auth_login() -> Result<String, String> {
    // Spawn gh auth login in a visible terminal so the user can see the device code
    // and complete the interactive browser-based auth flow.
    #[cfg(target_os = "windows")]
    let plan = gh_auth_login_launch_plan(GhAuthLoginPlatform::Windows);
    #[cfg(target_os = "macos")]
    let plan = gh_auth_login_launch_plan(GhAuthLoginPlatform::MacOs);
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let plan = gh_auth_login_launch_plan(GhAuthLoginPlatform::Unix);

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW_FLAG: u32 = 0x08000000;
        // The outer cmd is hidden; `start` creates a new visible console window.
        std::process::Command::new("cmd")
            .args(plan.args)
            .creation_flags(CREATE_NO_WINDOW_FLAG)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new(plan.program)
            .args(plan.args)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    Ok("Authentication started".to_string())
}

#[tauri::command]
pub async fn gh_create_repo(
    app: tauri::AppHandle,
    dir: String,
    name: String,
    private: bool,
    description: Option<String>,
) -> Result<GhRepoResult, String> {
    let (_, dir) = super::checkpoints::require_open_checkout(&app, &dir).await?;
    run_git(&dir, &["rev-parse", "--show-toplevel"]).await?;
    let visibility = if private { "--private" } else { "--public" };
    let has_commits = run_git(&dir, &["rev-parse", "--verify", "HEAD"])
        .await
        .is_ok();

    let mut args = vec![
        "repo",
        "create",
        visibility,
        "--source=.",
        "--remote=origin",
    ];

    if has_commits {
        args.push("--push");
    }

    let desc_string;
    if let Some(ref desc) = description {
        if !desc.trim().is_empty() {
            desc_string = format!("--description={}", desc);
            args.push(&desc_string);
        }
    }

    args.extend(["--", &name]);
    let output = run_gh_in(&dir, &args).await?;

    // gh repo create prints the URL on stdout
    let url = output.trim().to_string();

    Ok(GhRepoResult { url, name })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn checkout_git_does_not_discover_a_parent_repository() {
        let temp = tempfile::tempdir().unwrap();
        let project = dunce::canonicalize(temp.path()).unwrap();
        let child = project.join("paper");
        tokio::fs::create_dir(&child).await.unwrap();
        run_git(project.to_str().unwrap(), &["init"]).await.unwrap();
        assert!(
            run_git(child.to_str().unwrap(), &["rev-parse", "--show-toplevel"])
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn remote_add_treats_a_flag_like_name_as_a_positional_value() {
        let temp = tempfile::tempdir().unwrap();
        let project = dunce::canonicalize(temp.path()).unwrap();
        let dir = project.to_str().unwrap();
        run_git(dir, &["init"]).await.unwrap();
        run_git(
            dir,
            &["remote", "add", "--", "-f", "https://example.invalid/repo"],
        )
        .await
        .unwrap();
        assert_eq!(run_git(dir, &["remote"]).await.unwrap().trim(), "-f");
    }

    #[tokio::test]
    async fn thread_worktree_merge_aborts_conflicts_and_keeps_the_project_head() {
        let temp =
            std::env::temp_dir().join(format!("orchestratex-merge-{}", uuid::Uuid::new_v4()));
        let project = temp.join("project");
        let worktree = temp.join("worktree");
        tokio::fs::create_dir_all(&project).await.unwrap();
        let project_path = project.to_string_lossy();
        let worktree_path = worktree.to_string_lossy();
        for args in [
            &["init", "-b", "main"][..],
            &["config", "user.name", "OrchestraTeX test"],
            &["config", "user.email", "test@example.com"],
        ] {
            run_git(&project_path, args).await.unwrap();
        }
        tokio::fs::write(project.join("main.tex"), "base\n")
            .await
            .unwrap();
        run_git(&project_path, &["add", "main.tex"]).await.unwrap();
        run_git(&project_path, &["commit", "-m", "base"])
            .await
            .unwrap();
        run_git(
            &project_path,
            &["worktree", "add", "-b", "orchestratex/test", &worktree_path],
        )
        .await
        .unwrap();
        tokio::fs::write(project.join("main.tex"), "project version\n")
            .await
            .unwrap();
        tokio::fs::write(worktree.join("main.tex"), "thread version\n")
            .await
            .unwrap();
        run_git(&project_path, &["commit", "-am", "project version"])
            .await
            .unwrap();
        run_git(&worktree_path, &["commit", "-am", "thread version"])
            .await
            .unwrap();
        let head = run_git(&project_path, &["rev-parse", "HEAD"])
            .await
            .unwrap();
        let heads = merge_heads(&project_path, &worktree_path, "main")
            .await
            .unwrap();
        let preview = preview_thread_worktree(&project_path, &worktree_path, "main").await;
        assert!(preview.err().unwrap().contains("changes conflict"));
        let result = merge_thread_worktree(&project_path, &worktree_path, "main", &heads).await;
        assert!(result.unwrap_err().contains("changes conflict"));
        assert_eq!(
            run_git(&project_path, &["rev-parse", "HEAD"])
                .await
                .unwrap(),
            head
        );
        assert_eq!(
            run_git(&project_path, &["status", "--porcelain"])
                .await
                .unwrap(),
            ""
        );
        run_git(&project_path, &["worktree", "remove", &worktree_path])
            .await
            .unwrap();
        tokio::fs::remove_dir_all(temp).await.unwrap();
    }

    #[test]
    fn gh_auth_login_windows_launch_plan_uses_visible_cmd() {
        let plan = gh_auth_login_launch_plan(GhAuthLoginPlatform::Windows);

        assert_eq!(plan.program, "cmd");
        assert_eq!(plan.args, GH_AUTH_LOGIN_WINDOWS_ARGS.as_slice());
        assert!(plan.hide_outer_window);
    }

    #[test]
    fn gh_auth_login_macos_launch_plan_uses_terminal_app() {
        let plan = gh_auth_login_launch_plan(GhAuthLoginPlatform::MacOs);

        assert_eq!(plan.program, "osascript");
        assert_eq!(plan.args, GH_AUTH_LOGIN_MACOS_OSASCRIPT_ARGS.as_slice());
        assert!(plan
            .args
            .iter()
            .any(|arg| arg.contains("Terminal") && arg.contains("do script")));
        assert!(!plan.hide_outer_window);
    }

    #[test]
    fn gh_auth_login_unix_launch_plan_runs_gh_directly() {
        let plan = gh_auth_login_launch_plan(GhAuthLoginPlatform::Unix);

        assert_eq!(plan.program, "gh");
        assert_eq!(plan.args, GH_AUTH_LOGIN_ARGS.as_slice());
        assert_eq!(
            format!("{} {}", plan.program, plan.args.join(" ")),
            GH_AUTH_LOGIN_COMMAND
        );
        assert!(!plan.hide_outer_window);
    }

    #[test]
    fn parse_porcelain_v1_z_handles_special_paths_and_renames() {
        let input = concat!(
            "?? sections/methodology copy.tex\0",
            " M sections/tab\tname.tex\0",
            "A  sections/résumé — αβγ.tex\0",
            "?? trailing space.tex \0",
            " M arrow -> file.tex\0",
            "R  figures/modes.pdf\0old/modes.pdf\0",
            " D deleted.tex\0",
        );

        let changes = parse_porcelain_v1_z(input);
        assert_eq!(changes.len(), 7);

        assert_eq!(changes[0].path, "sections/methodology copy.tex");
        assert_eq!(changes[0].status, "untracked");
        assert!(!changes[0].staged);

        assert_eq!(changes[1].path, "sections/tab\tname.tex");
        assert_eq!(changes[1].status, "modified");
        assert!(!changes[1].staged);

        assert_eq!(changes[2].path, "sections/résumé — αβγ.tex");
        assert_eq!(changes[2].status, "added");
        assert!(changes[2].staged);

        assert_eq!(changes[3].path, "trailing space.tex ");
        assert_eq!(changes[3].status, "untracked");
        assert!(!changes[3].staged);

        assert_eq!(changes[4].path, "arrow -> file.tex");
        assert_eq!(changes[4].status, "modified");
        assert!(!changes[4].staged);

        assert_eq!(changes[5].path, "figures/modes.pdf");
        assert_eq!(changes[5].status, "renamed");
        assert!(changes[5].staged);
        assert_eq!(changes[5].original_path.as_deref(), Some("old/modes.pdf"));

        assert_eq!(changes[6].path, "deleted.tex");
        assert_eq!(changes[6].status, "deleted");
        assert!(!changes[6].staged);
    }

    #[test]
    fn parse_porcelain_v1_z_emits_mixed_staged_unstaged_and_conflicts() {
        let input = concat!(
            "MM sections/mixed.tex\0",
            "AM sections/added-then-edited.tex\0",
            "UU sections/conflicted.tex\0",
        );

        let changes = parse_porcelain_v1_z(input);
        assert_eq!(changes.len(), 5);

        assert_eq!(changes[0].path, "sections/mixed.tex");
        assert_eq!(changes[0].status, "modified");
        assert!(changes[0].staged);
        assert_eq!(changes[1].path, "sections/mixed.tex");
        assert_eq!(changes[1].status, "modified");
        assert!(!changes[1].staged);

        assert_eq!(changes[2].path, "sections/added-then-edited.tex");
        assert_eq!(changes[2].status, "added");
        assert!(changes[2].staged);
        assert_eq!(changes[3].path, "sections/added-then-edited.tex");
        assert_eq!(changes[3].status, "modified");
        assert!(!changes[3].staged);

        assert_eq!(changes[4].path, "sections/conflicted.tex");
        assert_eq!(changes[4].status, "conflict");
        assert!(!changes[4].staged);
    }
}
