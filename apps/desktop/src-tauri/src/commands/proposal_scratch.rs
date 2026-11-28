//! Bounded checkpoint materialization for proposal previews.
//!
//! TODO: Connect this to an isolated draft compiler and a preview UI. The normal
//! compiler is deliberately restricted to the open project and must not be used
//! with this directory until it supports isolated jobs.

use std::path::{Component, Path, PathBuf};
use tokio::io::AsyncWriteExt;

const MAX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_FILES: usize = 10_000;

/// Owns the scratch tree; dropping it removes the tree, including on errors.
pub(crate) struct ProposalScratch {
    directory: PathBuf,
}

impl Drop for ProposalScratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.directory);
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

async fn git(project: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let output = super::util::command("git")
        .args(args)
        .current_dir(project)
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
#[allow(dead_code)] // Used by the forthcoming isolated preview compiler.
pub(crate) async fn materialize(
    project: &str,
    checkpoint_id: &str,
    cache: &Path,
) -> Result<ProposalScratch, String> {
    let root = super::checkpoints::ensure_git_repo(project).await?;
    let commit = super::checkpoints::resolve_checkpoint_commit(project, checkpoint_id).await?;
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
    let entries = git(&root, &["ls-tree", "-rz", "--full-tree", &commit]).await?;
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
        let size = git(&root, &["cat-file", "-s", oid]).await?;
        let size: u64 = std::str::from_utf8(&size)
            .map_err(|e| e.to_string())?
            .trim()
            .parse::<u64>()
            .map_err(|e| e.to_string())?;
        total = total.checked_add(size).ok_or("Proposal is too large")?;
        if total > MAX_BYTES {
            return Err("Proposal is too large to preview".into());
        }
        let content = git(&root, &["cat-file", "blob", oid]).await?;
        if content.len() as u64 != size {
            return Err("Checkpoint object size changed".into());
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
    }
    Ok(scratch)
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn scratch_is_removed_on_drop() {
        let cache = tempfile::tempdir().unwrap();
        let directory = cache.path().join("proposal-test");
        std::fs::create_dir(&directory).unwrap();
        let scratch = ProposalScratch { directory };
        let path = scratch.path().to_owned();
        std::fs::write(path.join("main.tex"), "test").unwrap();
        drop(scratch);
        assert!(!path.exists());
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
        run(&["add", "main.tex"]);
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
        assert!(
            materialize(project.path().to_str().unwrap(), "test", project.path())
                .await
                .is_err()
        );
        drop(scratch);
        assert!(!path.exists());
    }
}
