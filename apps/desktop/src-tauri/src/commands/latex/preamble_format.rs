//! Precompiled preamble formats for pdfLaTeX live drafts.
//!
//! Loading the preamble takes most of a single pdfLaTeX pass: about half on a plain
//! article and up to 70% with TikZ and friends. Once a full build becomes the live seed,
//! its preamble is dumped into a format with mylatexformat in the background. Drafts
//! seeded from that build load the format and skip the preamble. The format lives in the
//! seed's own build directory, so it is discarded with the seed whenever the preamble,
//! include structure, compiler or build profile changes.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::Duration;

const FORMAT_DIR: &str = ".preamble-format";
const DUMP_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_REMEMBERED_FAILURES: usize = 64;

/// Formats that failed to dump or load, so the same seed does not retry them.
static FAILED: Mutex<Vec<u64>> = Mutex::new(Vec::new());

/// Whether drafts run by `engine` with `profile` can use a precompiled preamble.
///
/// Only pdfLaTeX qualifies: XeTeX cannot dump native fonts and LuaTeX keeps Lua state
/// outside the format. Custom arguments might change how the preamble behaves, and
/// shell escape can make the preamble depend on external programs, so both opt out.
pub(super) fn eligible(engine: &str, profile: &super::profile::BuildProfile) -> bool {
    engine == "pdflatex" && profile.custom_args.is_empty() && !profile.shell_escape
}

/// Identifies a format by the seed's source structure and the engine that dumps it.
pub(super) fn key(source_structure: u64, binary: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    (source_structure, binary).hash(&mut hasher);
    hasher.finish()
}

pub(super) fn failed(key: u64) -> bool {
    FAILED.lock().is_ok_and(|failed| failed.contains(&key))
}

pub(super) fn mark_failed(key: u64) {
    if let Ok(mut failed) = FAILED.lock() {
        if failed.contains(&key) {
            return;
        }
        if failed.len() >= MAX_REMEMBERED_FAILURES {
            failed.remove(0);
        }
        failed.push(key);
    }
}

fn job_name(file_name: &str) -> Option<&str> {
    Path::new(file_name).file_stem()?.to_str()
}

/// Where the format for `file_name` lives inside a build directory.
pub(super) fn format_file(build_dir: &Path, file_name: &str) -> Option<PathBuf> {
    Some(
        build_dir
            .join(FORMAT_DIR)
            .join(format!("{}.fmt", job_name(file_name)?)),
    )
}

/// The `-fmt` argument that loads `format`, which TeX names without its extension.
pub(super) fn format_arg(format: &Path) -> String {
    format!("-fmt={}", format.with_extension("").display())
}

/// Copy the seed's format into a draft's build directory, returning the draft's copy.
///
/// The draft gets its own copy so the seed can be cleaned up while the draft runs.
pub(super) fn stage(seed: &Path, output: &Path, file_name: &str) -> Option<PathBuf> {
    let source = format_file(seed, file_name)?;
    if !source.is_file() {
        return None;
    }
    let target = format_file(output, file_name)?;
    std::fs::create_dir_all(target.parent()?).ok()?;
    std::fs::hard_link(&source, &target)
        .or_else(|_| std::fs::copy(&source, &target).map(|_| ()))
        .ok()?;
    Some(target)
}

/// Whether a draft's log shows that TeX actually loaded the staged format.
pub(super) fn loaded(log: &str, file_name: &str) -> bool {
    let Some(job) = job_name(file_name) else {
        return false;
    };
    log.lines()
        .next()
        .is_some_and(|first| first.contains(&format!("format={job} ")))
}

/// Dump the preamble of `file_name` into the seed's build directory.
///
/// Runs in the background after a full build. The format appears atomically under its
/// final name only after a clean dump, so a draft never loads a partial file. Failures,
/// including a missing mylatexformat package, are remembered for this seed.
pub(super) async fn dump(
    binary: String,
    work_dir: PathBuf,
    file_name: String,
    seed: PathBuf,
    env_path: String,
    key: u64,
) {
    if failed(key) {
        return;
    }
    let (Some(job), Some(target)) = (job_name(&file_name), format_file(&seed, &file_name)) else {
        return;
    };
    let scratch = seed
        .join(FORMAT_DIR)
        .join(format!("dump-{}", uuid::Uuid::new_v4()));
    if tokio::fs::create_dir_all(&scratch).await.is_err() {
        return;
    }
    let source = if file_name.starts_with('-') {
        format!("./{file_name}")
    } else {
        file_name.clone()
    };
    let mut cmd = super::super::util::command(&binary);
    cmd.current_dir(&work_dir)
        .args([
            "-ini".to_string(),
            "-interaction=batchmode".into(),
            "-halt-on-error".into(),
            "-no-shell-escape".into(),
            format!("-output-directory={}", scratch.display()),
            format!("-jobname={job}"),
            "&pdflatex".into(),
            "mylatexformat.ltx".into(),
            source,
        ])
        .env("PATH", env_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let succeeded = match cmd.spawn() {
        Ok(mut child) => match tokio::time::timeout(DUMP_TIMEOUT, child.wait()).await {
            Ok(Ok(status)) => status.success(),
            _ => {
                let _ = child.kill().await;
                false
            }
        },
        Err(_) => false,
    };
    let dumped = scratch.join(format!("{job}.fmt"));
    let published = succeeded && tokio::fs::rename(&dumped, &target).await.is_ok();
    if !published && tokio::fs::try_exists(&seed).await.unwrap_or(false) {
        // A vanished seed was cleaned up mid-dump; that is not the format's fault.
        mark_failed(key);
    }
    let _ = tokio::fs::remove_dir_all(&scratch).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_pdflatex_drafts_use_a_precompiled_preamble() {
        let profile = super::super::profile::BuildProfile::default();
        assert!(eligible("pdflatex", &profile));
        for engine in ["xelatex", "lualatex", "tectonic", "latexmk"] {
            assert!(!eligible(engine, &profile));
        }
        let shell = super::super::profile::BuildProfile {
            shell_escape: true,
            ..profile.clone()
        };
        assert!(!eligible("pdflatex", &shell));
        let custom = super::super::profile::BuildProfile {
            custom_args: vec!["-8bit".into()],
            ..profile
        };
        assert!(!eligible("pdflatex", &custom));
    }

    #[test]
    fn stages_a_private_copy_and_names_it_for_tex() {
        let root = tempfile::tempdir().unwrap();
        let (seed, draft) = (root.path().join("seed"), root.path().join("draft"));
        std::fs::create_dir_all(&draft).unwrap();
        assert!(stage(&seed, &draft, "paper.tex").is_none());

        let format = format_file(&seed, "paper.tex").unwrap();
        std::fs::create_dir_all(format.parent().unwrap()).unwrap();
        std::fs::write(&format, b"format").unwrap();
        let staged = stage(&seed, &draft, "paper.tex").unwrap();
        assert_eq!(staged, draft.join(".preamble-format/paper.fmt"));
        std::fs::remove_dir_all(&seed).unwrap();
        assert_eq!(std::fs::read(&staged).unwrap(), b"format");
        assert_eq!(
            format_arg(&staged),
            format!("-fmt={}", draft.join(".preamble-format/paper").display())
        );
    }

    #[test]
    fn recognizes_the_loaded_format_from_the_log_banner() {
        let banner = "This is pdfTeX, Version 3.141592653-2.6-1.40.25 (TeX Live 2023) \
                      (preloaded format=paper 2026.12.13)  13 DEC 2026 00:40\n";
        assert!(loaded(banner, "paper.tex"));
        assert!(!loaded(
            &banner.replace("format=paper", "format=pdflatex"),
            "paper.tex"
        ));
        assert!(!loaded("", "paper.tex"));
    }

    #[test]
    fn remembers_failures_per_seed() {
        let first = key(1, "/usr/bin/pdflatex");
        let other = key(2, "/usr/bin/pdflatex");
        assert_ne!(first, other);
        mark_failed(first);
        assert!(failed(first));
        assert!(!failed(other));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dumps_and_loads_a_real_preamble_when_pdflatex_is_installed() {
        let env_path = std::env::var("PATH").unwrap_or_default();
        let Some(pdflatex) = std::env::split_paths(&env_path)
            .map(|dir| dir.join("pdflatex"))
            .find(|path| path.is_file())
        else {
            return;
        };
        let project = tempfile::tempdir().unwrap();
        let seed = project.path().join("seed");
        let draft = project.path().join("draft");
        std::fs::create_dir_all(&seed).unwrap();
        std::fs::create_dir_all(&draft).unwrap();
        std::fs::write(
            project.path().join("paper.tex"),
            "\\documentclass{article}\n\\usepackage{amsmath}\n\\newcommand{\\thing}{Loaded}\n\
             \\begin{document}\n\\thing\\ $a^2$\n\\end{document}\n",
        )
        .unwrap();
        let pdflatex = pdflatex.to_string_lossy().into_owned();
        let key = key(u64::MAX, &pdflatex);
        dump(
            pdflatex.clone(),
            project.path().to_path_buf(),
            "paper.tex".into(),
            seed.clone(),
            env_path.clone(),
            key,
        )
        .await;
        if failed(key) {
            // mylatexformat is part of TeX Live's latex-extra collection and may be absent.
            return;
        }
        let staged = stage(&seed, &draft, "paper.tex").expect("format dumped");
        let status = tokio::process::Command::new(&pdflatex)
            .current_dir(project.path())
            .args([
                "-interaction=nonstopmode".to_string(),
                format!("-output-directory={}", draft.display()),
                format_arg(&staged),
                "paper.tex".into(),
            ])
            .stdout(Stdio::null())
            .status()
            .await
            .unwrap();
        assert!(status.success());
        let log = std::fs::read_to_string(draft.join("paper.log")).unwrap();
        assert!(loaded(&log, "paper.tex"));
        assert!(draft.join("paper.pdf").is_file());
    }
}
