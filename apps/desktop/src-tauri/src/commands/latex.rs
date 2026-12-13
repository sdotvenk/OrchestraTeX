pub mod turn_build;

use super::util::command;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Child;
use tokio::sync::Mutex;

pub(crate) mod live;
pub(crate) mod live_engine;
pub(crate) mod pdf_review;
mod preamble_format;
pub(crate) mod profile;
mod synctex;
pub(crate) mod texpresso;

use live::{BuildArtifacts, BuildMode, JobDirectory, SeedKey};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaTeXDistribution {
    pub name: String,
    pub id: String,
    pub description: String,
    pub install_command: Option<String>,
    pub download_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallProgress {
    pub stage: String,
    pub message: String,
    pub progress: Option<f32>, // 0.0 to 1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallResult {
    pub success: bool,
    pub message: String,
    pub needs_restart: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompilerInfo {
    pub name: String,
    pub path: Option<String>,
    pub available: bool,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaTeXCompilersStatus {
    pub pdflatex: CompilerInfo,
    pub xelatex: CompilerInfo,
    pub lualatex: CompilerInfo,
    pub latexmk: CompilerInfo,
    pub tectonic: CompilerInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LatexDiagnostic {
    pub file: String,
    pub line: u32,
    pub message: String,
    pub severity: String, // "error" | "warning"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompilationResult {
    pub compiler: String,
    pub success: bool,
    pub cancelled: bool,
    pub exit_code: Option<i32>,
    pub pdf_path: Option<String>,
    pub error: Option<String>,
    pub duration_ms: u64,
    pub errors: Vec<LatexDiagnostic>,
    pub warnings: Vec<LatexDiagnostic>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompileOutputEvent {
    pub line: String,
    pub is_error: bool,
    pub is_warning: bool,
    pub request_id: u64,
}

#[derive(Default)]
struct CompilationProcess {
    request_id: Option<u64>,
    latest_request: u64,
    child: Option<Child>,
}

#[derive(Default)]
pub struct LaTeXCompilationState {
    process: Mutex<CompilationProcess>,
    generation: AtomicU64,
    artifacts: Mutex<BuildArtifacts>,
    profile_writes: Mutex<()>,
}

pub fn build_tex_env_path() -> String {
    let existing = std::env::var("PATH").unwrap_or_default();
    let mut extras: Vec<String> = Vec::new();

    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            extras.push(format!("{}/Library/TinyTeX/bin/universal-darwin", home));
            extras.push(format!("{}/Library/TinyTeX/bin/arm64-darwin", home));
            extras.push(format!("{}/Library/TinyTeX/bin/x86_64-darwin", home));
            extras.push(format!("{}/.cargo/bin", home));
            extras.push(format!("{}/.local/bin", home));
        }
        extras.push("/Library/TeX/texbin".to_string());
        extras.push("/opt/homebrew/bin".to_string());
        extras.push("/usr/local/bin".to_string());
        for year in (2020..=2030).rev() {
            extras.push(format!("/usr/local/texlive/{}/bin/universal-darwin", year));
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            extras.push(format!("{}\\TinyTeX\\bin\\windows", appdata));
            extras.push(format!("{}\\TinyTeX\\bin\\win32", appdata));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            extras.push(format!("{}\\Programs\\MiKTeX\\miktex\\bin\\x64", local));
            extras.push(format!("{}\\Programs\\tectonic", local));
            extras.push(format!("{}\\Microsoft\\WinGet\\Links", local));
            extras.push(format!("{}\\Microsoft\\WindowsApps", local));
        }
        if let Ok(program_files) = std::env::var("ProgramFiles") {
            extras.push(format!("{}\\WinGet\\Links", program_files));
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            extras.push(format!("{}\\.cargo\\bin", profile));
        }
        extras.push(r"C:\Program Files\MiKTeX\miktex\bin\x64".to_string());
        extras.push(r"C:\Program Files (x86)\MiKTeX\miktex\bin".to_string());
        for year in (2020..=2030).rev() {
            extras.push(format!(r"C:\texlive\{}\bin\windows", year));
            extras.push(format!(r"C:\texlive\{}\bin\win32", year));
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(home) = std::env::var("HOME") {
            extras.push(format!("{}/.TinyTeX/bin/x86_64-linux", home));
            extras.push(format!("{}/.TinyTeX/bin/aarch64-linux", home));
            extras.push(format!("{}/.cargo/bin", home));
            extras.push(format!("{}/.local/bin", home));
            extras.push(format!("{}/bin", home));
        }
        extras.push("/usr/local/bin".to_string());
        extras.push("/usr/bin".to_string());
        for year in (2020..=2030).rev() {
            extras.push(format!("/usr/local/texlive/{}/bin/x86_64-linux", year));
        }
    }

    let sep = if cfg!(target_os = "windows") {
        ";"
    } else {
        ":"
    };

    let mut seen: HashSet<String> = HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    for entry in extras
        .into_iter()
        .chain(existing.split(sep).map(|s| s.to_string()))
    {
        let trimmed = entry.trim().to_string();
        if !trimmed.is_empty() && seen.insert(trimmed.clone()) {
            parts.push(trimmed);
        }
    }
    parts.join(sep)
}

const AUTO_COMPILERS: [&str; 5] = ["latexmk", "pdflatex", "xelatex", "lualatex", "tectonic"];

async fn is_executable(path: &Path) -> bool {
    let Ok(metadata) = tokio::fs::metadata(path).await else {
        return false;
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }

    metadata.is_file()
}

async fn find_compiler(name: &str) -> CompilerInfo {
    find_compiler_on_path(name, &build_tex_env_path()).await
}

async fn find_compiler_on_path(name: &str, env_path: &str) -> CompilerInfo {
    #[cfg(target_os = "windows")]
    let binaries = [
        format!("{name}.exe"),
        format!("{name}.bat"),
        format!("{name}.cmd"),
    ];
    #[cfg(not(target_os = "windows"))]
    let binaries = [name.to_string()];

    let check_version = AUTO_COMPILERS.contains(&name);
    for directory in std::env::split_paths(env_path) {
        if !directory.is_absolute() {
            continue;
        }
        for binary in &binaries {
            let path = directory.join(binary);
            if !is_executable(&path).await {
                continue;
            }
            let version = if check_version {
                let Some(version) = probe_compiler_version(&path, env_path).await else {
                    continue;
                };
                Some(version)
            } else {
                None
            };
            return CompilerInfo {
                name: name.to_string(),
                path: Some(path.to_string_lossy().into_owned()),
                available: true,
                version,
            };
        }
    }

    CompilerInfo {
        name: name.to_string(),
        path: None,
        available: false,
        version: None,
    }
}

async fn probe_compiler_version(path: &Path, env_path: &str) -> Option<String> {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        command(path.to_str()?)
            .arg("--version")
            .env("PATH", env_path)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .ok()?
    .ok()?;

    if !output.status.success() {
        return None;
    }

    // Some engines report their version on stderr.
    let version = [&output.stdout, &output.stderr]
        .into_iter()
        .find_map(|bytes| {
            let text = String::from_utf8_lossy(bytes);
            text.lines()
                .map(str::trim)
                .find(|line| !line.is_empty())
                .map(str::to_owned)
        });
    version
}

async fn resolve_installed_compiler(preferred: &str, env_path: &str) -> Option<CompilerInfo> {
    let fallback = [preferred, "tectonic"];
    let candidates = if preferred == "auto" {
        &AUTO_COMPILERS[..]
    } else if preferred == "tectonic" {
        &fallback[..1]
    } else {
        &fallback[..]
    };

    for &candidate in candidates {
        if AUTO_COMPILERS.contains(&candidate) {
            let compiler = find_compiler_on_path(candidate, env_path).await;
            if compiler.available {
                return Some(compiler);
            }
        }
    }
    None
}

#[tauri::command]
pub async fn latex_detect_compilers() -> Result<LaTeXCompilersStatus, String> {
    let (pdflatex, xelatex, lualatex, latexmk, tectonic) = tokio::join!(
        find_compiler("pdflatex"),
        find_compiler("xelatex"),
        find_compiler("lualatex"),
        find_compiler("latexmk"),
        find_compiler("tectonic"),
    );

    Ok(LaTeXCompilersStatus {
        pdflatex,
        xelatex,
        lualatex,
        latexmk,
        tectonic,
    })
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn has_any_compiler(status: &LaTeXCompilersStatus) -> bool {
    status.pdflatex.available
        || status.xelatex.available
        || status.lualatex.available
        || status.latexmk.available
        || status.tectonic.available
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
async fn is_compiler_detectable_after_install() -> bool {
    match latex_detect_compilers().await {
        Ok(status) => has_any_compiler(&status),
        Err(_) => false,
    }
}

pub fn build_compile_args(
    compiler: &str,
    latexmk_engine: Option<&str>,
    user_args: &[String],
    file_name: &str,
) -> Vec<String> {
    let mut cmd_args = Vec::new();

    if compiler == "tectonic" {
        cmd_args.push("-X".to_string());
        cmd_args.push("compile".to_string());
        cmd_args.push("--synctex".to_string());
        cmd_args.push("--keep-logs".to_string());
    } else {
        if compiler == "latexmk" {
            let engine_flag = match latexmk_engine.unwrap_or("pdflatex") {
                "xelatex" => "-xelatex",
                "lualatex" => "-lualatex",
                _ => "-pdf",
            };
            cmd_args.push(engine_flag.to_string());
        }
        cmd_args.push("-interaction=nonstopmode".to_string());
        cmd_args.push("-file-line-error".to_string());
        cmd_args.push("-synctex=1".to_string());
    }

    for arg in user_args {
        if !arg.trim().is_empty() {
            cmd_args.push(arg.clone());
        }
    }

    cmd_args.push(file_name.to_string());
    cmd_args
}

fn extract_input_line_number(line: &str) -> u32 {
    if let Some(idx) = line.find("on input line ") {
        let rest = &line[idx + "on input line ".len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u32>() {
            return n;
        }
    }
    if let Some(idx) = line.find("at lines ") {
        let rest = &line[idx + "at lines ".len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u32>() {
            return n;
        }
    }
    if let Some(idx) = line.find("at line ") {
        let rest = &line[idx + "at line ".len()..];
        let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if let Ok(n) = digits.parse::<u32>() {
            return n;
        }
    }
    0
}

fn try_parse_file_line_diagnostic(line: &str) -> Option<LatexDiagnostic> {
    let line = line.trim();
    let (trimmed, severity, has_engine_prefix) = match line.strip_prefix("error: ") {
        Some(rest) => (rest, "error", true),
        None => match line.strip_prefix("warning: ") {
            Some(rest) => (rest, "warning", true),
            None => (line, "error", false),
        },
    };
    // Format: `<file>:<line>: <message>`
    // Ignore warning prefixes or compiler banners that happen to contain colons
    if trimmed.starts_with("LaTeX ")
        || trimmed.starts_with("Package ")
        || trimmed.starts_with("Class ")
        || trimmed.starts_with("Overfull ")
        || trimmed.starts_with("Underfull ")
    {
        return None;
    }

    let bytes = trimmed.as_bytes();
    for (idx, b) in bytes.iter().enumerate() {
        if *b != b':' {
            continue;
        }
        let after = &trimmed[idx + 1..];
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            continue;
        }
        let after_digits = &after[digits.len()..];
        if !after_digits.starts_with(": ") {
            continue;
        }
        let file_part = trimmed[..idx].trim();
        let lower = file_part.to_ascii_lowercase();
        let looks_like_file = lower.ends_with(".tex")
            || lower.ends_with(".ltx")
            || lower.ends_with(".sty")
            || lower.ends_with(".cls")
            || lower.ends_with(".bib")
            || file_part.contains('/')
            || file_part.contains('\\');
        if file_part.is_empty() || (!looks_like_file && !has_engine_prefix) {
            continue;
        }
        let line_num = digits.parse::<u32>().ok()?;
        let msg = after_digits[2..].trim().to_string();
        if msg.is_empty() {
            continue;
        }
        let clean_file = file_part
            .strip_prefix("./")
            .unwrap_or(file_part)
            .to_string();
        return Some(LatexDiagnostic {
            file: clean_file,
            line: line_num,
            message: msg,
            severity: severity.to_string(),
        });
    }

    None
}

fn tex_error_text(message: &str) -> &str {
    message
        .trim()
        .trim_start_matches("! ")
        .trim_end_matches('.')
}

pub fn parse_latex_diagnostics(
    log_and_output: &str,
    default_file: &str,
) -> (Vec<LatexDiagnostic>, Vec<LatexDiagnostic>) {
    let mut errors: Vec<LatexDiagnostic> = Vec::new();
    let mut warnings: Vec<LatexDiagnostic> = Vec::new();
    let mut seen: HashSet<(String, String, u32, String)> = HashSet::new();

    let lines: Vec<&str> = log_and_output.lines().collect();
    // Tectonic repeats TeX log errors with a more precise source path on stderr.
    let tectonic_diagnostics: Vec<LatexDiagnostic> = lines
        .iter()
        .filter(|line| {
            let line = line.trim_start();
            line.starts_with("error: ") || line.starts_with("warning: ")
        })
        .filter_map(|line| try_parse_file_line_diagnostic(line))
        .collect();
    let tectonic_errors: HashSet<_> = tectonic_diagnostics
        .iter()
        .filter(|diag| diag.severity == "error")
        .map(|diag| (diag.line, tex_error_text(&diag.message)))
        .collect();
    let tectonic_sources: HashSet<_> = tectonic_diagnostics
        .iter()
        .map(|diag| diag.file.as_str())
        .collect();
    let mut current_file = default_file.to_string();

    let mut push_diag = |diag: LatexDiagnostic| {
        let key = (
            diag.severity.clone(),
            diag.file.clone(),
            diag.line,
            diag.message.clone(),
        );
        if seen.insert(key) {
            if diag.severity == "error" {
                errors.push(diag);
            } else {
                warnings.push(diag);
            }
        }
    };

    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Track active file(s) when TeX opens (./foo.tex
        let mut search_from = 0;
        while let Some(rel_pos) = trimmed[search_from..].find('(') {
            let abs_pos = search_from + rel_pos;
            let after_paren = &trimmed[abs_pos + 1..];
            let token: String = after_paren
                .chars()
                .take_while(|c| !c.is_whitespace() && *c != ')' && *c != '(')
                .collect();
            let extensionless_input = Path::new(&token).extension().is_none()
                && (token.contains('/') || tectonic_sources.contains(token.as_str()));
            if token.ends_with(".tex")
                || token.ends_with(".sty")
                || token.ends_with(".cls")
                || extensionless_input
            {
                current_file = token.strip_prefix("./").unwrap_or(&token).to_string();
            }
            search_from = abs_pos + 1;
        }

        // 1. -file-line-error format (`./main.tex:42: Undefined control sequence.`)
        if let Some(diag) = try_parse_file_line_diagnostic(trimmed) {
            current_file = diag.file.clone();
            push_diag(diag);
            continue;
        }

        // 2. Classic `! <error>` format with following `l.<line>`
        if let Some(err_msg) = trimmed.strip_prefix("! ") {
            let mut err_line: u32 = 0;
            for lookahead in lines.iter().skip(i + 1).take(6) {
                let lt = lookahead.trim();
                if let Some(rest) = lt.strip_prefix("l.") {
                    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
                    if let Ok(n) = digits.parse::<u32>() {
                        err_line = n;
                        break;
                    }
                }
            }
            if tectonic_errors.contains(&(err_line, tex_error_text(err_msg))) {
                continue;
            }
            push_diag(LatexDiagnostic {
                file: current_file.clone(),
                line: err_line,
                message: err_msg.trim().to_string(),
                severity: "error".to_string(),
            });
            continue;
        }

        // 3. Tectonic / generic fatal error lines
        if let Some(rest) = trimmed.strip_prefix("error: ") {
            if !tectonic_errors.is_empty()
                && matches!(
                    rest,
                    "something bad happened inside XeTeX; its output follows:"
                        | "the XeTeX engine had an unrecoverable error"
                )
            {
                continue;
            }
            push_diag(LatexDiagnostic {
                file: current_file.clone(),
                line: 0,
                message: rest.trim().to_string(),
                severity: "error".to_string(),
            });
            continue;
        }

        // 4. Warnings
        let is_warning_line = trimmed.starts_with("LaTeX Warning:")
            || trimmed.starts_with("LaTeX Font Warning:")
            || (trimmed.starts_with("Package ") && trimmed.contains(" Warning:"))
            || (trimmed.starts_with("Class ") && trimmed.contains(" Warning:"))
            || trimmed.starts_with("Overfull \\")
            || trimmed.starts_with("Underfull \\")
            || trimmed.starts_with("warning:");

        if is_warning_line {
            let warn_line = extract_input_line_number(trimmed);
            push_diag(LatexDiagnostic {
                file: current_file.clone(),
                line: warn_line,
                message: trimmed.to_string(),
                severity: "warning".to_string(),
            });
        }
    }

    (errors, warnings)
}

async fn project_diagnostic_paths<'a>(
    diagnostics: impl Iterator<Item = &'a mut LatexDiagnostic>,
    project: &Path,
    work_dir: &Path,
) {
    let Ok(project) = tokio::fs::canonicalize(project).await else {
        return;
    };

    let mut paths = HashMap::<String, Option<String>>::new();
    for diagnostic in diagnostics {
        let resolved = if let Some(cached) = paths.get(&diagnostic.file) {
            cached.clone()
        } else {
            let source = work_dir.join(&diagnostic.file);
            let mut with_extension = source.as_os_str().to_os_string();
            with_extension.push(".tex");

            let mut resolved = None;
            for candidate in [source, PathBuf::from(with_extension)] {
                let Ok(path) = tokio::fs::canonicalize(candidate).await else {
                    continue;
                };
                if let Ok(relative) = path.strip_prefix(&project) {
                    if tokio::fs::metadata(&path)
                        .await
                        .is_ok_and(|stat| stat.is_file())
                    {
                        resolved = Some(relative.to_string_lossy().replace('\\', "/"));
                        break;
                    }
                }
            }
            paths.insert(diagnostic.file.clone(), resolved.clone());
            resolved
        };
        if let Some(relative) = resolved {
            diagnostic.file = relative;
        }
    }
}

pub(crate) fn validate_relative_main_file(main_file: &str) -> Result<(), String> {
    let rel = Path::new(main_file);
    for comp in rel.components() {
        match comp {
            std::path::Component::ParentDir
            | std::path::Component::RootDir
            | std::path::Component::Prefix(_) => {
                return Err(format!(
                    "Invalid main file path '{}': must be relative to project directory",
                    main_file
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

async fn stream_compile_output(
    stream: impl tokio::io::AsyncRead + Unpin,
    app: AppHandle,
    collected_lines: Arc<Mutex<Vec<String>>>,
    stderr_is_error: bool,
    request_id: Option<u64>,
) {
    const MAX_BATCH_LINES: usize = 32;
    const FLUSH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(50);

    let mut lines = BufReader::new(stream).lines();
    let mut batch: Vec<CompileOutputEvent> = Vec::with_capacity(MAX_BATCH_LINES);
    let mut flush_tick = tokio::time::interval(FLUSH_INTERVAL);
    flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            next = lines.next_line() => {
                match next {
                    Ok(Some(line)) => {
                        let is_warning = line.contains("Warning:")
                            || line.starts_with("warning:")
                            || line.starts_with("Overfull \\")
                            || line.starts_with("Underfull \\");
                        let is_error = !is_warning
                            && (stderr_is_error
                                || line.starts_with("! ")
                                || line.contains("Error")
                                || line.starts_with("error:")
                                || try_parse_file_line_diagnostic(&line).is_some());
                        {
                            let mut guard = collected_lines.lock().await;
                            if guard.len() < 4000 {
                                guard.push(line.clone());
                            }
                        }
                        if let Some(id) = request_id {
                            batch.push(CompileOutputEvent {
                                line,
                                is_error,
                                is_warning,
                                request_id: id,
                            });
                        }
                        if batch.len() >= MAX_BATCH_LINES {
                            let to_emit = std::mem::take(&mut batch);
                            let _ = app.emit_to("main", "latex-compile-output-batch", to_emit);
                        }
                    }
                    _ => break,
                }
            }
            _ = flush_tick.tick(), if !batch.is_empty() => {
                let to_emit = std::mem::take(&mut batch);
                let _ = app.emit_to("main", "latex-compile-output-batch", to_emit);
            }
        }
    }
    if !batch.is_empty() {
        let _ = app.emit_to("main", "latex-compile-output-batch", batch);
    }
}

async fn stop_process(process: &mut CompilationProcess) -> bool {
    process.request_id = None;
    let Some(mut child) = process.child.take() else {
        return false;
    };
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // latexmk may have a TeX or bibliography child holding the output pipes.
        let _ = command("/bin/kill")
            .args(["-KILL", "--", &format!("-{pid}")])
            .output()
            .await;
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        let taskkill = std::env::var_os("SystemRoot")
            .map(|path| PathBuf::from(path).join("System32").join("taskkill.exe"));
        if let Some(path) = taskkill {
            if let Some(path) = path.to_str() {
                let _ = command(path)
                    .args(["/T", "/F", "/PID", &pid.to_string()])
                    .output()
                    .await;
            }
        }
    }
    let _ = child.kill().await;
    true
}

fn mirror_source_dirs(source: &Path, target: &Path) -> Result<(), String> {
    for entry in walkdir::WalkDir::new(source)
        .max_depth(6)
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || {
                let name = entry.file_name().to_string_lossy();
                entry.file_type().is_dir() && !name.starts_with('.') && name != "node_modules"
            }
        })
        .filter_map(Result::ok)
        .filter(|entry| entry.depth() > 0)
    {
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|e| e.to_string())?;
        let destination = target.join(relative);
        if !destination.starts_with(target) || entry.path().starts_with(target) {
            continue;
        }
        std::fs::create_dir_all(destination).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Pick the single-pass engine for a live draft of `engine`.
///
/// Drafts rerun one TeX pass against the auxiliary files of the last full build, so any
/// engine that can read those files from its output directory can preview live:
/// Tectonic, pdfLaTeX, XeLaTeX and LuaLaTeX directly, and latexmk through the TeX engine
/// it drives, taken from the same distribution so formats match.
async fn draft_engine(
    engine: &str,
    compiler_bin: &str,
    latexmk_engine: &str,
    custom_args: &[String],
    lua_draft: Option<&str>,
    env_path: &str,
) -> Option<(String, String)> {
    match engine {
        "tectonic" => (!custom_args.iter().any(|arg| arg == "--untrusted"))
            .then(|| (engine.to_string(), compiler_bin.to_string())),
        "pdflatex" | "xelatex" | "lualatex" => Some((engine.to_string(), compiler_bin.to_string())),
        "latexmk" if custom_args.is_empty() => {
            if let Some(lua) = lua_draft {
                return Some(("lualatex".into(), lua.to_string()));
            }
            let child = match latexmk_engine {
                "xelatex" | "lualatex" => latexmk_engine,
                _ => "pdflatex",
            };
            // Prefer the engine beside this latexmk so the draft uses the same TeX tree.
            let sibling_dir = Path::new(compiler_bin).parent()?.to_path_buf();
            let pinned = std::env::join_paths(
                std::iter::once(sibling_dir).chain(std::env::split_paths(env_path)),
            )
            .ok()?
            .to_string_lossy()
            .into_owned();
            let found = find_compiler_on_path(child, &pinned).await;
            found.path.map(|path| (child.to_string(), path))
        }
        _ => None,
    }
}

/// Run the same build arguments as the live compiler in an isolated tree.
///
/// Tectonic is preferred because it never runs shell escape. Without it, the first
/// installed pdfLaTeX, XeLaTeX or LuaLaTeX runs with shell escape disabled.
pub(crate) async fn build_proposal(
    main: &Path,
    output: &Path,
    cancelled: &mut tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    let env_path = build_tex_env_path();
    let mut engine = "tectonic";
    let mut compiler = find_compiler_on_path(engine, &env_path).await.path;
    for candidate in ["pdflatex", "xelatex", "lualatex"] {
        if compiler.is_some() {
            break;
        }
        engine = candidate;
        compiler = find_compiler_on_path(candidate, &env_path).await.path;
    }
    let compiler = compiler.ok_or("Install a TeX engine to preview proposals")?;
    let name = main
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid main file")?;
    let work_dir = main.parent().ok_or("Invalid main file")?;
    let profile = profile::BuildProfile::default();
    if engine != "tectonic" {
        // TeX writes the .aux of each \include beside it inside the output directory.
        let (source, target) = (work_dir.to_path_buf(), output.to_path_buf());
        tokio::task::spawn_blocking(move || mirror_source_dirs(&source, &target))
            .await
            .map_err(|e| e.to_string())??;
    }
    // The draft path needs the auxiliary files produced by a full build.
    for mode in [BuildMode::Full, BuildMode::Draft] {
        let args = live::build_args(engine, "pdflatex", &profile, name, output, mode, &[]);
        if *cancelled.borrow() {
            return Err("Proposal preview cancelled".into());
        }
        let mut cmd = command(&compiler);
        cmd.current_dir(work_dir)
            .args(args)
            .env("PATH", &env_path)
            .kill_on_drop(true)
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(unix)]
        cmd.process_group(0);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start {engine}: {e}"))?;
        let mut stderr = child.stderr.take().ok_or("Missing compiler stderr")?;
        let reader = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut bytes = Vec::new();
            let _ = stderr.read_to_end(&mut bytes).await;
            bytes
        });
        let status = tokio::select! {
            result = child.wait() => result.map_err(|e| e.to_string())?,
            _ = cancelled.changed() => {
                let mut process = CompilationProcess {
                    child: Some(child),
                    ..Default::default()
                };
                stop_process(&mut process).await;
                reader.abort();
                return Err("Proposal preview cancelled".into());
            }
        };
        let stderr = reader.await.map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!(
                "Proposal build failed: {}",
                String::from_utf8_lossy(&stderr).trim()
            ));
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn latex_compile(
    app: AppHandle,
    state: State<'_, LaTeXCompilationState>,
    project_state: State<'_, std::sync::Mutex<crate::commands::fs::ProjectState>>,
    directory: String,
    main_file: String,
    mode: BuildMode,
    request_id: u64,
) -> Result<CompilationResult, String> {
    validate_relative_main_file(&main_file)?;
    let started_at = std::time::Instant::now();

    let my_gen = {
        let mut process = state.process.lock().await;
        if request_id <= process.latest_request {
            return Ok(CompilationResult {
                compiler: "auto".into(),
                success: false,
                cancelled: true,
                exit_code: None,
                pdf_path: None,
                error: None,
                duration_ms: 0,
                errors: vec![],
                warnings: vec![],
            });
        }
        process.latest_request = request_id;
        let generation = state.generation.fetch_add(1, Ordering::SeqCst) + 1;
        stop_process(&mut process).await;
        process.request_id = Some(request_id);
        generation
    };
    let current_project = snapshot_project_path(&project_state)?;
    let (project, main_path) = tokio::task::spawn_blocking(move || {
        let project = dunce::canonicalize(current_project).map_err(|e| e.to_string())?;
        if dunce::canonicalize(directory).map_err(|e| e.to_string())? != project {
            return Err("Build directory must be the open project".into());
        }
        let main =
            crate::commands::fs::canonical_path_in_project(&project.join(main_file), &project)?;
        if main
            .extension()
            .and_then(|ext| ext.to_str())
            .is_none_or(|ext| !ext.eq_ignore_ascii_case("tex"))
        {
            return Err("Select a .tex main file".into());
        }
        Ok::<_, String>((project, main))
    })
    .await
    .map_err(|e| e.to_string())??;
    let work_dir = main_path.parent().ok_or("Missing TeX working directory")?;
    let file_name = main_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid main filename")?;
    let profile = profile::load(&app).await?;
    let structure = {
        let project = project.clone();
        let main = main_path.clone();
        tokio::task::spawn_blocking(move || live::source_structure(&project, &main, mode))
            .await
            .map_err(|e| e.to_string())??
    };
    let env_path = build_tex_env_path();
    let (custom_path, mut env_path) = (profile.custom_compiler_path.as_deref(), env_path);
    let mut latexmk_engine = profile.latexmk_engine.clone();
    let mut lua_draft = None;
    let detected = if profile.compiler == "auto" && custom_path.is_none() {
        let lua_pair = if structure.needs_lua {
            live::system_lua_pair(&env_path).await
        } else {
            None
        };
        if let Some((latexmk, lualatex)) = lua_pair {
            if let Some(bin_dir) = latexmk
                .path
                .as_deref()
                .and_then(|path| Path::new(path).parent())
            {
                let pinned =
                    std::iter::once(bin_dir.to_path_buf()).chain(std::env::split_paths(&env_path));
                env_path = std::env::join_paths(pinned)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .into_owned();
            }
            latexmk_engine = "lualatex".into();
            lua_draft = lualatex.path;
            Some(latexmk)
        } else {
            let tectonic = find_compiler_on_path("tectonic", &env_path).await;
            if tectonic.available {
                Some(tectonic)
            } else {
                // Existing system-only installs remain usable when Tectonic is absent.
                resolve_installed_compiler("auto", &env_path).await
            }
        }
    } else {
        resolve_installed_compiler(&profile.compiler, &env_path).await
    };

    let (engine, compiler_bin) = if let Some(path) = custom_path {
        let path = PathBuf::from(path);
        if !path.is_absolute() || !is_executable(&path).await {
            return Err("Custom compiler path must be an absolute path to an executable".into());
        }
        let engine = if profile.compiler == "auto" {
            detected.map_or_else(|| "latexmk".to_string(), |info| info.name)
        } else {
            profile.compiler.clone()
        };
        (engine, path.to_string_lossy().into_owned())
    } else {
        let info = detected.ok_or("No executable LaTeX compiler found")?;
        (
            info.name,
            info.path.ok_or("No executable LaTeX compiler found")?,
        )
    };

    let make_result =
        |cancelled: bool, exit_code, pdf_path: Option<String>, error, errors, warnings| {
            CompilationResult {
                compiler: engine.clone(),
                success: !cancelled && exit_code == Some(0) && pdf_path.is_some(),
                cancelled,
                exit_code,
                pdf_path,
                error,
                duration_ms: started_at.elapsed().as_millis() as u64,
                errors,
                warnings,
            }
        };
    let cancelled = || make_result(true, None, None, None, Vec::new(), Vec::new());
    if state.generation.load(Ordering::SeqCst) != my_gen {
        return Ok(cancelled());
    }

    let mut seed_key = Some(SeedKey {
        source_structure: structure.fingerprint,
        main_file: main_path.clone(),
        binary: compiler_bin.clone(),
        compiler: engine.clone(),
        profile: profile.clone(),
        latexmk_engine: latexmk_engine.clone(),
    });
    let draft = draft_engine(
        &engine,
        &compiler_bin,
        &latexmk_engine,
        &profile.custom_args,
        lua_draft.as_deref(),
        &env_path,
    )
    .await;
    let draft_supported = draft.is_some();
    let seed_dir = if mode == BuildMode::Draft {
        if !draft_supported {
            return Ok(cancelled());
        }
        let artifacts = state.artifacts.lock().await;
        // Take the copy under the artifact lock so the last successful full seed stays available.
        let source = seed_key
            .as_ref()
            .and_then(|key| artifacts.seed(&project, key));
        let Some(source) = source else {
            return Ok(cancelled());
        };
        if !tokio::fs::try_exists(source.join(file_name).with_extension("aux"))
            .await
            .unwrap_or(false)
        {
            return Ok(cancelled());
        }
        let source = source.to_path_buf();
        Some((artifacts, source))
    } else {
        None
    };

    let output = JobDirectory::create(&project).await?;
    let output_path = output.path().to_path_buf();
    let (run_engine, run_bin) = match (&draft, mode) {
        (Some((draft_engine, draft_bin)), BuildMode::Draft) => {
            (draft_engine.as_str(), draft_bin.as_str())
        }
        _ => (engine.as_str(), compiler_bin.as_str()),
    };
    let format_key = preamble_format::key(structure.fingerprint, run_bin);
    let use_format =
        preamble_format::eligible(run_engine, &profile) && !preamble_format::failed(format_key);
    let mut hidden_aux = Vec::new();
    let mut staged_format = None;
    if let Some((_artifacts, seed_dir)) = seed_dir {
        let output = output_path.clone();
        let working = work_dir.to_path_buf();
        let name = file_name.to_string();
        (hidden_aux, staged_format) = tokio::task::spawn_blocking(move || {
            let hidden = live::stage_seed(&seed_dir, &output, &working)?;
            // A precompiled preamble lets the draft skip straight to the document body.
            let format = use_format
                .then(|| preamble_format::stage(&seed_dir, &output, &name))
                .flatten();
            Ok::<_, String>((hidden, format))
        })
        .await
        .map_err(|e| e.to_string())??;
    }
    if engine != "tectonic" {
        for directory in structure.source_dirs {
            tokio::fs::create_dir_all(output_path.join(directory))
                .await
                .map_err(|e| e.to_string())?;
        }
    }
    let mut cmd_args = live::build_args(
        run_engine,
        &latexmk_engine,
        &profile,
        file_name,
        &output_path,
        mode,
        &hidden_aux,
    );
    if let Some(format) = &staged_format {
        let source = cmd_args.len() - 1;
        cmd_args.insert(source, preamble_format::format_arg(format));
    }
    let mut cmd = command(run_bin);
    cmd.current_dir(work_dir)
        .args(&cmd_args)
        .env("PATH", &env_path)
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);

    let (stdout, stderr) = {
        let mut process = state.process.lock().await;
        if state.generation.load(Ordering::SeqCst) != my_gen
            || snapshot_project_path(&project_state)
                .ok()
                .as_deref()
                .map(Path::new)
                != Some(project.as_path())
        {
            return Ok(cancelled());
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start compiler '{run_bin}': {e}"))?;
        let pipes = (child.stdout.take(), child.stderr.take());
        process.child = Some(child);
        pipes
    };

    let collected = Arc::new(Mutex::new(Vec::new()));
    let log_request = (mode == BuildMode::Full).then_some(request_id);
    let stdout_task = stdout.map(|pipe| {
        tokio::spawn(stream_compile_output(
            pipe,
            app.clone(),
            collected.clone(),
            false,
            log_request,
        ))
    });
    let review_app = app.clone();
    let stderr_task = stderr.map(|pipe| {
        tokio::spawn(stream_compile_output(
            pipe,
            app,
            collected.clone(),
            engine != "tectonic",
            log_request,
        ))
    });
    if let Some(task) = stdout_task {
        let _ = task.await;
    }
    if let Some(task) = stderr_task {
        let _ = task.await;
    }

    let exit_code = {
        let mut process = state.process.lock().await;
        if state.generation.load(Ordering::SeqCst) != my_gen {
            return Ok(cancelled());
        }
        let Some(mut child) = process.child.take() else {
            return Ok(cancelled());
        };
        process.request_id = None;
        child
            .wait()
            .await
            .map_err(|e| format!("Failed to wait for compiler: {e}"))?
            .code()
    };

    let base = output_path.join(file_name);
    let pdf = base.with_extension("pdf");
    if staged_format.is_some() {
        let log = tokio::fs::read_to_string(base.with_extension("log"))
            .await
            .unwrap_or_default();
        // A TeX error in the body is normal while typing; only a format TeX could not
        // load disables the precompiled preamble for this seed.
        if !preamble_format::loaded(&log, file_name) {
            preamble_format::mark_failed(format_key);
        }
    }
    let sidecar_exists = tokio::fs::symlink_metadata(base.with_extension("synctex.gz"))
        .await
        .or(tokio::fs::symlink_metadata(base.with_extension("synctex")).await)
        .is_ok_and(|metadata| metadata.is_file());
    let pdf_exists = tokio::fs::symlink_metadata(&pdf)
        .await
        .is_ok_and(|m| m.is_file());
    if exit_code == Some(0) && pdf_exists && sidecar_exists {
        let attachment_pdf = {
            let (project, pdf, main) = (project.clone(), pdf.clone(), main_path.clone());
            let hashes = structure.source_hashes.clone();
            tokio::task::spawn_blocking(move || {
                let bytes = live::read_attachment_pdf(&project, &pdf).ok()?;
                if mode == BuildMode::Full {
                    let _ = pdf_review::retain(&review_app, &project, &main, &pdf, &bytes, &hashes);
                }
                Some(bytes.into())
            })
            .await
            .ok()
            .flatten()
        };
        // Publish only with the matching sidecar and after a final generation/project check.
        let process = state.process.lock().await;
        if state.generation.load(Ordering::SeqCst) != my_gen
            || snapshot_project_path(&project_state)
                .ok()
                .as_deref()
                .is_none_or(|path| Path::new(path) != project)
        {
            return Ok(cancelled());
        }
        if mode == BuildMode::Draft || !draft_supported {
            seed_key = None;
        }
        if seed_key.is_some() {
            if let Some((draft_engine, draft_bin)) = &draft {
                let key = preamble_format::key(structure.fingerprint, draft_bin);
                if preamble_format::eligible(draft_engine, &profile)
                    && !preamble_format::failed(key)
                {
                    tokio::spawn(preamble_format::dump(
                        draft_bin.clone(),
                        work_dir.to_path_buf(),
                        file_name.to_string(),
                        output_path.clone(),
                        env_path.clone(),
                        key,
                    ));
                }
            }
        }
        let mut artifacts = state.artifacts.lock().await;
        artifacts.project(&project).publish(
            output,
            pdf.clone(),
            attachment_pdf,
            work_dir.to_path_buf(),
            structure.source_hashes,
            seed_key,
            mode == BuildMode::Full,
        );
        drop(process);
        if mode == BuildMode::Draft {
            return Ok(make_result(
                false,
                exit_code,
                Some(pdf.to_string_lossy().into_owned()),
                None,
                vec![],
                vec![],
            ));
        }
    } else if mode == BuildMode::Draft {
        return Ok(make_result(false, exit_code, None, None, vec![], vec![]));
    }

    let mut combined_log = tokio::fs::read_to_string(base.with_extension("log"))
        .await
        .unwrap_or_default();
    let lines = collected.lock().await;
    combined_log.push('\n');
    combined_log.push_str(&lines.join("\n"));
    drop(lines);
    let (mut errors, mut warnings) = parse_latex_diagnostics(&combined_log, file_name);
    project_diagnostic_paths(errors.iter_mut().chain(&mut warnings), &project, work_dir).await;
    if state.generation.load(Ordering::SeqCst) != my_gen {
        return Ok(cancelled());
    }
    let error = if exit_code != Some(0) {
        Some(format!("Compilation failed with exit code {exit_code:?}"))
    } else if !pdf_exists {
        Some("PDF was not generated".to_string())
    } else if !sidecar_exists {
        Some("The compiler did not produce a SyncTeX sidecar".to_string())
    } else {
        None
    };
    let path = error.is_none().then(|| pdf.to_string_lossy().into_owned());
    Ok(make_result(false, exit_code, path, error, errors, warnings))
}

#[tauri::command]
pub async fn latex_stop_compilation(
    state: State<'_, LaTeXCompilationState>,
    request_id: u64,
) -> Result<bool, String> {
    let mut process = state.process.lock().await;
    process.latest_request = process.latest_request.max(request_id);
    if process.request_id != Some(request_id) {
        return Ok(false);
    }
    state.generation.fetch_add(1, Ordering::SeqCst);
    Ok(stop_process(&mut process).await)
}

#[tauri::command]
pub async fn latex_set_preview_artifact(
    state: State<'_, LaTeXCompilationState>,
    project_state: State<'_, std::sync::Mutex<crate::commands::fs::ProjectState>>,
    pdf_path: String,
    elapsed_ms: Option<u32>,
) -> Result<(), String> {
    let path = snapshot_project_path(&project_state)?;
    let mut artifacts = state.artifacts.lock().await;
    if let Some(mode) = artifacts.display(Path::new(&path), PathBuf::from(pdf_path)) {
        if let Some(elapsed_ms) = elapsed_ms.filter(|_| cfg!(debug_assertions)) {
            eprintln!("[LaTeX preview] {mode:?} edit to visible: {elapsed_ms} ms");
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn latex_capture_pdf_attachment(
    state: State<'_, LaTeXCompilationState>,
    agent: State<'_, super::agent::AgentManagerState>,
    project_state: State<'_, std::sync::Mutex<super::fs::ProjectState>>,
    project_path: String,
    pdf_path: String,
) -> Result<super::agent::types::AttachmentInput, String> {
    let _lifecycle = agent.lifecycle.read().await;
    let project = PathBuf::from(super::fs::require_open_project(
        &project_state,
        &project_path,
    )?);
    let pdf = PathBuf::from(pdf_path);
    let bytes = state
        .artifacts
        .lock()
        .await
        .attachment_pdf(&project, &pdf)?;
    tokio::task::spawn_blocking(move || {
        let filename = pdf
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Current.pdf");
        Ok(super::agent::types::AttachmentInput {
            data_url: Some(format!(
                "data:application/pdf;base64,{}",
                super::agent::binary::encode_base64(&bytes),
            )),
            file_path: None,
            mime: "application/pdf".into(),
            filename: filename.into(),
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

impl LaTeXCompilationState {
    pub async fn shutdown(&self) {
        {
            let mut process = self.process.lock().await;
            self.generation.fetch_add(1, Ordering::SeqCst);
            stop_process(&mut process).await;
        }
        let artifacts = std::mem::take(&mut *self.artifacts.lock().await);
        artifacts.cleanup().await;
    }
}

#[tauri::command]
pub async fn latex_clean_aux_files(
    project: tauri::State<'_, std::sync::Mutex<super::fs::ProjectState>>,
    directory: String,
    main_file: Option<String>,
) -> Result<Vec<String>, String> {
    clean_aux_files(&project, &directory, main_file).await
}

async fn clean_aux_files(
    project: &std::sync::Mutex<super::fs::ProjectState>,
    directory: &str,
    main_file: Option<String>,
) -> Result<Vec<String>, String> {
    let directory = super::fs::require_open_project(project, directory)?;
    let aux_extensions = [
        ".aux",
        ".log",
        ".out",
        ".toc",
        ".lof",
        ".lot",
        ".fls",
        ".fdb_latexmk",
        ".bbl",
        ".blg",
        ".nav",
        ".snm",
        ".vrb",
        ".xdv",
        ".bcf",
        ".run.xml",
    ];

    let mut removed: Vec<String> = Vec::new();

    if let Some(ref mf) = main_file {
        if !mf.trim().is_empty() {
            validate_relative_main_file(mf)?;
            let main_rel_path = Path::new(mf);
            let work_dir: PathBuf = match main_rel_path.parent() {
                Some(parent) if !parent.as_os_str().is_empty() => {
                    Path::new(&directory).join(parent)
                }
                _ => Path::new(&directory).to_path_buf(),
            };
            let work_dir = super::fs::canonical_project_path(&work_dir, &directory)?;
            let file_name = main_rel_path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| mf.clone());
            let base_name = file_name.strip_suffix(".tex").unwrap_or(&file_name);

            for ext in &aux_extensions {
                let candidate_name = format!("{}{}", base_name, ext);
                let file_path = work_dir.join(&candidate_name);
                if tokio::fs::try_exists(&file_path).await.unwrap_or(false)
                    && tokio::fs::remove_file(&file_path).await.is_ok()
                {
                    removed.push(candidate_name);
                }
            }
            return Ok(removed);
        }
    }

    // Fallback when no main_file is configured: remove auxiliary files in directory root
    let mut entries = tokio::fs::read_dir(&directory)
        .await
        .map_err(|e| format!("Failed to read directory: {}", e))?;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if aux_extensions.iter().any(|ext| name.ends_with(ext))
            && tokio::fs::remove_file(&path).await.is_ok()
        {
            removed.push(name.to_string());
        }
    }

    Ok(removed)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SynctexResult {
    pub file: String,
    pub line: u32,
    pub column: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SynctexViewResult {
    pub page: u32,
    pub x: f64,
    pub y: f64,
    pub h: f64,
    pub v: f64,
    pub width: f64,
    pub height: f64,
}

fn decode_process_bytes(bytes: &[u8]) -> String {
    if let Ok(s) = String::from_utf8(bytes.to_vec()) {
        s
    } else {
        #[cfg(target_os = "windows")]
        {
            let (decoded, _, _) = encoding_rs::GBK.decode(bytes);
            decoded.into_owned()
        }
        #[cfg(not(target_os = "windows"))]
        {
            String::from_utf8_lossy(bytes).into_owned()
        }
    }
}

pub fn parse_synctex_view_output(stdout: &str) -> Result<SynctexViewResult, String> {
    let mut page: Option<u32> = None;
    let mut x: Option<f64> = None;
    let mut y: Option<f64> = None;
    let mut h: Option<f64> = None;
    let mut v: Option<f64> = None;
    let mut width: Option<f64> = None;
    let mut height: Option<f64> = None;
    let mut in_result = false;

    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed == "SyncTeX result begin" {
            in_result = true;
            continue;
        }
        if trimmed == "SyncTeX result end" && page.is_some() {
            break;
        }
        if !in_result && !trimmed.starts_with("Page:") {
            continue;
        }
        if let Some(val) = trimmed.strip_prefix("Page:") {
            if page.is_none() {
                page = val.trim().parse().ok();
            }
        } else if let Some(val) = trimmed.strip_prefix("x:") {
            if x.is_none() {
                x = val.trim().parse().ok();
            }
        } else if let Some(val) = trimmed.strip_prefix("y:") {
            if y.is_none() {
                y = val.trim().parse().ok();
            }
        } else if let Some(val) = trimmed.strip_prefix("h:") {
            if h.is_none() {
                h = val.trim().parse().ok();
            }
        } else if let Some(val) = trimmed.strip_prefix("v:") {
            if v.is_none() {
                v = val.trim().parse().ok();
            }
        } else if let Some(val) = trimmed.strip_prefix("W:") {
            if width.is_none() {
                width = val.trim().parse().ok();
            }
        } else if let Some(val) = trimmed.strip_prefix("H:") {
            if height.is_none() {
                height = val.trim().parse().ok();
            }
        }
    }

    let page_num = page.ok_or_else(|| "Could not find PDF position for this line".to_string())?;
    Ok(SynctexViewResult {
        page: page_num,
        x: x.unwrap_or(0.0),
        y: y.unwrap_or(0.0),
        h: h.unwrap_or(x.unwrap_or(0.0)),
        v: v.unwrap_or(y.unwrap_or(0.0)),
        width: width.unwrap_or(100.0),
        height: height.unwrap_or(14.0),
    })
}

fn snapshot_project_path(
    project_state: &State<'_, std::sync::Mutex<crate::commands::fs::ProjectState>>,
) -> Result<String, String> {
    super::fs::open_project_path(project_state)
}

async fn sync_build_source(
    state: &LaTeXCompilationState,
    project: &str,
    pdf: &str,
) -> Result<Option<PathBuf>, String> {
    let pdf = Path::new(pdf);
    let dir = state
        .artifacts
        .lock()
        .await
        .source_dir(Path::new(project), pdf)
        .map(Path::to_path_buf);
    if dir.is_none() && is_managed_build_path(pdf) {
        return Err("This build artifact is unavailable".into());
    }
    Ok(dir)
}

fn is_managed_build_path(path: &Path) -> bool {
    path.components().any(|part| {
        part.as_os_str()
            .to_string_lossy()
            .starts_with(live::BUILD_DIR_PREFIX)
    })
}

fn validated_synctex_source(
    mut result: SynctexResult,
    base: &Path,
    project: &str,
) -> Result<SynctexResult, String> {
    let source = dunce::canonicalize(base.join(&result.file))
        .map_err(|_| "Could not resolve SyncTeX source path")?;
    let source = crate::commands::fs::canonical_project_path(&source, project)?;
    if is_managed_build_path(&source) {
        return Err("SyncTeX position refers to a build intermediate".into());
    }
    result.file = source.to_string_lossy().into_owned();
    Ok(result)
}

#[tauri::command]
pub async fn latex_synctex_edit(
    state: State<'_, LaTeXCompilationState>,
    project_state: State<'_, std::sync::Mutex<crate::commands::fs::ProjectState>>,
    pdf_path: String,
    page: u32,
    x: f64,
    y: f64,
    require_current: Option<bool>,
) -> Result<SynctexResult, String> {
    let project_path = snapshot_project_path(&project_state)?;
    let source_dir = sync_build_source(&state, &project_path, &pdf_path).await?;
    let require_current = require_current.unwrap_or(false);
    if require_current && source_dir.is_none() {
        return Err("A full build is required to add a PDF comment".into());
    }
    let synctex_bin = if source_dir.is_none() {
        find_compiler("synctex").await.path
    } else {
        None
    };
    let Some(synctex_bin) = synctex_bin else {
        let build_pdf = pdf_path.clone();
        let build_project = project_path.clone();
        let mut result = tokio::task::spawn_blocking(move || {
            let pdf = Path::new(&pdf_path);
            let project = Path::new(&project_path);
            crate::commands::fs::validate_path_within_project(&pdf_path, &project_path)?;
            let (map, source_dir) = match source_dir.as_deref() {
                Some(dir) => (synctex::SyncMap::load_build(pdf, project, dir)?, dir),
                None => (
                    synctex::SyncMap::load_cached_in_project(pdf, project)?,
                    pdf.parent().unwrap_or(project),
                ),
            };
            validated_synctex_source(map.edit(page, x, y)?, source_dir, &project_path)
        })
        .await
        .map_err(|error| format!("Could not read SyncTeX data: {error}"))??;
        if require_current {
            let hash = state.artifacts.lock().await.full_source_hash(
                Path::new(&build_project),
                Path::new(&build_pdf),
                Path::new(&result.file),
            );
            let source = tokio::fs::read(&result.file)
                .await
                .map_err(|error| error.to_string())?;
            if hash != Some(live::source_hash(&source)) {
                return Err("The source has changed since this full build".into());
            }
            result.source_text =
                Some(String::from_utf8(source).map_err(|error| error.to_string())?);
        }
        return Ok(result);
    };

    let pdf_check = pdf_path.clone();
    let proj_check = project_path.clone();
    tokio::task::spawn_blocking(move || {
        crate::commands::fs::validate_path_within_project(&pdf_check, &proj_check)?;
        synctex::validate_sidecar_in_project(Path::new(&pdf_check), Path::new(&proj_check))
    })
    .await
    .map_err(|error| format!("Could not validate SyncTeX paths: {error}"))??;

    let input_spec = format!("{}:{}:{}:{}", page, x, y, pdf_path);
    let mut cmd = command(&synctex_bin);
    cmd.arg("edit")
        .arg("-o")
        .arg(&input_spec)
        .env("PATH", build_tex_env_path());

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to run synctex: {} (bin={})", e, synctex_bin))?;

    if !output.status.success() {
        let stderr = decode_process_bytes(&output.stderr);
        return Err(format!("synctex edit failed: {}", stderr));
    }

    let stdout = decode_process_bytes(&output.stdout);

    let mut file = String::new();
    let mut line: u32 = 0;
    let mut column: u32 = 0;

    for output_line in stdout.lines() {
        if let Some(val) = output_line.strip_prefix("Input:") {
            file = val.trim().to_string();
        } else if let Some(val) = output_line.strip_prefix("Line:") {
            line = val.trim().parse().unwrap_or(0);
        } else if let Some(val) = output_line.strip_prefix("Column:") {
            column = val.trim().parse().unwrap_or(0);
        }
    }

    if file.is_empty() || line == 0 {
        return Err("Could not find source location for this position".to_string());
    }

    tokio::task::spawn_blocking(move || {
        let base = Path::new(&pdf_path)
            .parent()
            .unwrap_or(Path::new(&project_path));
        validated_synctex_source(
            SynctexResult {
                file,
                line,
                column,
                source_text: None,
            },
            base,
            &project_path,
        )
    })
    .await
    .map_err(|error| format!("Could not resolve SyncTeX source: {error}"))?
}

#[tauri::command]
pub async fn latex_synctex_view(
    state: State<'_, LaTeXCompilationState>,
    project_state: State<'_, std::sync::Mutex<crate::commands::fs::ProjectState>>,
    pdf_path: String,
    tex_path: String,
    line: u32,
    column: u32,
) -> Result<SynctexViewResult, String> {
    let project_path = snapshot_project_path(&project_state)?;
    let source_dir = sync_build_source(&state, &project_path, &pdf_path).await?;
    let synctex_bin = if source_dir.is_none() {
        find_compiler("synctex").await.path
    } else {
        None
    };
    let Some(synctex_bin) = synctex_bin else {
        return tokio::task::spawn_blocking(move || {
            let pdf = Path::new(&pdf_path);
            let project = Path::new(&project_path);
            crate::commands::fs::validate_path_within_project(&pdf_path, &project_path)?;
            let source =
                crate::commands::fs::canonical_project_path(Path::new(&tex_path), &project_path)?;
            let map = match source_dir.as_deref() {
                Some(dir) => synctex::SyncMap::load_build(pdf, project, dir)?,
                None => synctex::SyncMap::load_cached_in_project(pdf, project)?,
            };
            map.view(&source, line, column)
        })
        .await
        .map_err(|error| format!("Could not read SyncTeX data: {error}"))?;
    };

    let pdf_check = pdf_path.clone();
    let tex_check = tex_path.clone();
    let proj_check = project_path.clone();
    tokio::task::spawn_blocking(move || {
        crate::commands::fs::validate_path_within_project(&pdf_check, &proj_check)?;
        crate::commands::fs::validate_path_within_project(&tex_check, &proj_check)?;
        synctex::validate_sidecar_in_project(Path::new(&pdf_check), Path::new(&proj_check))
    })
    .await
    .map_err(|error| format!("Could not validate SyncTeX paths: {error}"))??;

    let input_spec = format!("{}:{}:{}", line, column.max(1), tex_path);
    let mut cmd = command(&synctex_bin);
    cmd.arg("view")
        .arg("-i")
        .arg(&input_spec)
        .arg("-o")
        .arg(&pdf_path)
        .env("PATH", build_tex_env_path());

    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Failed to run synctex: {} (bin={})", e, synctex_bin))?;

    if !output.status.success() {
        let stderr = decode_process_bytes(&output.stderr);
        return Err(format!("synctex view failed: {}", stderr));
    }

    let stdout = decode_process_bytes(&output.stdout);
    parse_synctex_view_output(&stdout)
}

/// Get recommended LaTeX distributions for the current platform
#[tauri::command]
pub async fn latex_get_distributions() -> Result<Vec<LaTeXDistribution>, String> {
    let mut distributions = Vec::new();

    #[cfg(target_os = "windows")]
    {
        distributions.push(LaTeXDistribution {
            name: "TinyTeX".to_string(),
            id: "tinytex".to_string(),
            description: "Recommended. Lightweight (~150MB), cross-platform, with on-demand package installation.".to_string(),
            install_command: None,
            download_url: Some("https://yihui.org/tinytex/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "Tectonic".to_string(),
            id: "tectonic".to_string(),
            description: "Modern standalone Rust TeX engine with automatic package fetching."
                .to_string(),
            install_command: Some("winget install tectonic-typesetting.tectonic".to_string()),
            download_url: Some("https://tectonic-typesetting.github.io/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "MiKTeX".to_string(),
            id: "miktex".to_string(),
            description: "Popular Windows distribution with on-demand package installation."
                .to_string(),
            install_command: Some("winget install MiKTeX.MiKTeX".to_string()),
            download_url: Some("https://miktex.org/download".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "TeX Live".to_string(),
            id: "texlive".to_string(),
            description: "Full-featured distribution, larger download size (~4GB).".to_string(),
            install_command: None,
            download_url: Some("https://tug.org/texlive/acquire-netinstall.html".to_string()),
        });
    }

    #[cfg(target_os = "macos")]
    {
        distributions.push(LaTeXDistribution {
            name: "TinyTeX".to_string(),
            id: "tinytex".to_string(),
            description: "Recommended. Lightweight (~150MB), cross-platform, with on-demand package installation.".to_string(),
            install_command: None,
            download_url: Some("https://yihui.org/tinytex/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "Tectonic".to_string(),
            id: "tectonic".to_string(),
            description:
                "Fast standalone Rust TeX engine via Homebrew with automatic package fetching."
                    .to_string(),
            install_command: Some("brew install tectonic".to_string()),
            download_url: Some("https://tectonic-typesetting.github.io/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "BasicTeX".to_string(),
            id: "basictex".to_string(),
            description:
                "Smaller installation (~100MB). May need to install additional packages via tlmgr."
                    .to_string(),
            install_command: Some("brew install --cask basictex".to_string()),
            download_url: Some("https://tug.org/mactex/morepackages.html".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "MacTeX".to_string(),
            id: "mactex".to_string(),
            description: "Full TeX Live distribution with Mac-specific tools (~5GB).".to_string(),
            install_command: Some("brew install --cask mactex".to_string()),
            download_url: Some("https://tug.org/mactex/".to_string()),
        });
    }

    #[cfg(target_os = "linux")]
    {
        distributions.push(LaTeXDistribution {
            name: "TinyTeX".to_string(),
            id: "tinytex".to_string(),
            description: "Recommended. Lightweight (~150MB), cross-platform, with on-demand package installation.".to_string(),
            install_command: None,
            download_url: Some("https://yihui.org/tinytex/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "Tectonic".to_string(),
            id: "tectonic".to_string(),
            description: "Modern standalone Rust TeX engine with automatic package fetching."
                .to_string(),
            install_command: None,
            download_url: Some("https://tectonic-typesetting.github.io/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "TeX Live (Full)".to_string(),
            id: "texlive-full".to_string(),
            description: "Complete TeX Live installation with all packages (~5GB).".to_string(),
            install_command: Some(get_linux_install_command("texlive-full")),
            download_url: Some("https://tug.org/texlive/".to_string()),
        });
        distributions.push(LaTeXDistribution {
            name: "TeX Live (Basic + CJK)".to_string(),
            id: "texlive-cjk".to_string(),
            description: "Basic installation with CJK (Chinese/Japanese/Korean) support."
                .to_string(),
            install_command: Some(get_linux_install_command("texlive-cjk")),
            download_url: None,
        });
    }

    Ok(distributions)
}

#[cfg(target_os = "linux")]
fn get_linux_install_command(package: &str) -> String {
    if Path::new("/usr/bin/apt").exists() {
        match package {
            "texlive-full" => "sudo apt install -y texlive-full".to_string(),
            "texlive-cjk" => "sudo apt install -y texlive-base texlive-xetex texlive-lang-chinese texlive-lang-japanese texlive-lang-korean".to_string(),
            _ => format!("sudo apt install -y {}", package),
        }
    } else if Path::new("/usr/bin/dnf").exists() {
        match package {
            "texlive-full" => "sudo dnf install -y texlive-scheme-full".to_string(),
            "texlive-cjk" => {
                "sudo dnf install -y texlive-scheme-basic texlive-xetex texlive-ctex".to_string()
            }
            _ => format!("sudo dnf install -y {}", package),
        }
    } else if Path::new("/usr/bin/pacman").exists() {
        match package {
            "texlive-full" => "sudo pacman -S --noconfirm texlive".to_string(),
            "texlive-cjk" => "sudo pacman -S --noconfirm texlive-basic texlive-xetex texlive-langchinese texlive-langjapanese texlive-langkorean".to_string(),
            _ => format!("sudo pacman -S --noconfirm {}", package),
        }
    } else {
        "# Please install TeX Live manually from https://tug.org/texlive/".to_string()
    }
}

/// Install LaTeX distribution
fn requires_manual_install(distribution: &str, linux: bool) -> bool {
    distribution == "tinytex" || (linux && distribution == "tectonic")
}

#[tauri::command]
pub async fn latex_install(
    app: AppHandle,
    distribution_id: String,
) -> Result<InstallResult, String> {
    if requires_manual_install(&distribution_id, cfg!(target_os = "linux")) {
        return Err(format!(
            "No verified automatic installer is available for {distribution_id} on this platform. Open the distribution's official instructions to install it manually."
        ));
    }
    let _ = app.emit_to(
        "main",
        "latex-install-progress",
        InstallProgress {
            stage: "starting".to_string(),
            message: "Preparing installation...".to_string(),
            progress: Some(0.0),
        },
    );

    #[cfg(target_os = "windows")]
    {
        return install_windows(&app, &distribution_id).await;
    }

    #[cfg(target_os = "macos")]
    {
        return install_macos(&app, &distribution_id).await;
    }

    #[cfg(target_os = "linux")]
    {
        return install_linux(&app, &distribution_id).await;
    }

    #[allow(unreachable_code)]
    Err("Unsupported platform".to_string())
}

#[cfg(target_os = "windows")]
async fn install_windows(app: &AppHandle, distribution_id: &str) -> Result<InstallResult, String> {
    match distribution_id {
        "miktex" => {
            install_winget_windows(
                app,
                "MiKTeX.MiKTeX",
                "MiKTeX",
                "https://miktex.org/download",
            )
            .await
        }
        "tectonic" => {
            install_winget_windows(
                app,
                "tectonic-typesetting.tectonic",
                "Tectonic",
                "https://tectonic-typesetting.github.io/",
            )
            .await
        }
        _ => Ok(InstallResult {
            success: false,
            message:
                "Please download and install this distribution manually from the official website."
                    .to_string(),
            needs_restart: false,
        }),
    }
}

#[cfg(target_os = "windows")]
async fn install_winget_windows(
    app: &AppHandle,
    package_id: &str,
    display_name: &str,
    fallback_url: &str,
) -> Result<InstallResult, String> {
    let _ = app.emit_to(
        "main",
        "latex-install-progress",
        InstallProgress {
            stage: "checking".to_string(),
            message: "Checking for winget...".to_string(),
            progress: Some(0.1),
        },
    );

    let env_path = build_tex_env_path();
    let winget_bin = find_compiler_on_path("winget", &env_path)
        .await
        .path
        .unwrap_or_else(|| "winget".to_string());
    let winget_check = command(&winget_bin)
        .arg("--version")
        .env("PATH", &env_path)
        .output()
        .await;

    if winget_check.is_err() || !winget_check.unwrap().status.success() {
        return Ok(InstallResult {
            success: false,
            message: format!(
                "winget is not available. Please install {} manually from {}",
                display_name, fallback_url
            ),
            needs_restart: false,
        });
    }

    let _ = app.emit_to(
        "main",
        "latex-install-progress",
        InstallProgress {
            stage: "installing".to_string(),
            message: format!(
                "Installing {} via winget... This may take several minutes.",
                display_name
            ),
            progress: Some(0.2),
        },
    );

    let mut child = command(&winget_bin)
        .args([
            "install",
            "--id",
            package_id,
            "--exact",
            "--source",
            "winget",
            "--accept-package-agreements",
            "--accept-source-agreements",
        ])
        .env("PATH", &env_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("Failed to start winget: {}", e))?;

    if let Some(stdout) = child.stdout.take() {
        let app_clone = app.clone();
        tokio::spawn(async move {
            let reader = BufReader::new(stdout);
            let mut lines = reader.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = app_clone.emit_to(
                    "main",
                    "latex-install-progress",
                    InstallProgress {
                        stage: "installing".to_string(),
                        message: line,
                        progress: None,
                    },
                );
            }
        });
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("Installation failed: {}", e))?;

    if status.success() {
        let detected = is_compiler_detectable_after_install().await;
        let _ = app.emit_to(
            "main",
            "latex-install-progress",
            InstallProgress {
                stage: "complete".to_string(),
                message: format!("{} installed successfully!", display_name),
                progress: Some(1.0),
            },
        );

        Ok(InstallResult {
            success: true,
            message: if detected {
                format!(
                    "{} installed successfully and compiler detection is ready.",
                    display_name
                )
            } else {
                format!(
                    "{} installed successfully. Please restart the application to detect the new installation.",
                    display_name
                )
            },
            needs_restart: !detected,
        })
    } else {
        Ok(InstallResult {
            success: false,
            message: format!(
                "Installation failed. Please try installing {} manually from {}",
                display_name, fallback_url
            ),
            needs_restart: false,
        })
    }
}

#[cfg(target_os = "macos")]
async fn install_macos(app: &AppHandle, distribution_id: &str) -> Result<InstallResult, String> {
    match distribution_id {
        "tectonic" => install_brew(app, "tectonic", false).await,
        "mactex" | "basictex" => install_brew(app, distribution_id, true).await,
        _ => Ok(InstallResult {
            success: false,
            message: "Unknown distribution".to_string(),
            needs_restart: false,
        }),
    }
}

#[cfg(target_os = "macos")]
async fn install_brew(
    app: &AppHandle,
    package: &str,
    is_cask: bool,
) -> Result<InstallResult, String> {
    let _ = app.emit_to(
        "main",
        "latex-install-progress",
        InstallProgress {
            stage: "checking".to_string(),
            message: "Checking for Homebrew...".to_string(),
            progress: Some(0.1),
        },
    );

    let env_path = build_tex_env_path();
    let brew_bin = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"]
        .into_iter()
        .find(|p| Path::new(p).exists())
        .unwrap_or("brew");

    let brew_check = command(brew_bin)
        .arg("--version")
        .env("PATH", &env_path)
        .output()
        .await;

    if brew_check.is_err() || !brew_check.unwrap().status.success() {
        return Ok(InstallResult {
            success: false,
            message: "Homebrew is not installed. Please install Homebrew first (https://brew.sh) or download manually.".to_string(),
            needs_restart: false,
        });
    }

    let _ = app.emit_to(
        "main",
        "latex-install-progress",
        InstallProgress {
            stage: "installing".to_string(),
            message: format!(
                "Installing {} via Homebrew... This may take a while.",
                package
            ),
            progress: Some(0.2),
        },
    );

    let mut args = vec!["install"];
    if is_cask {
        args.push("--cask");
    }
    args.push(package);
    if package == "tectonic" && find_compiler("tectonic").await.available {
        return Ok(tectonic_install_success());
    }

    let mut child = command(brew_bin)
        .args(&args)
        .env("PATH", &env_path)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("Failed to start brew: {}", e))?;

    if let Some(stdout) = child.stdout.take() {
        let app_clone = app.clone();
        tokio::spawn(async move {
            let reader = BufReader::new(stdout);
            let mut lines = reader.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let _ = app_clone.emit_to(
                    "main",
                    "latex-install-progress",
                    InstallProgress {
                        stage: "installing".to_string(),
                        message: line,
                        progress: None,
                    },
                );
            }
        });
    }

    let status = child
        .wait()
        .await
        .map_err(|e| format!("Installation failed: {}", e))?;

    if status.success() {
        let detected = if package == "tectonic" {
            find_compiler("tectonic").await.available
        } else {
            is_compiler_detectable_after_install().await
        };
        let _ = app.emit_to(
            "main",
            "latex-install-progress",
            InstallProgress {
                stage: "complete".to_string(),
                message: format!("{} installed successfully!", package),
                progress: Some(1.0),
            },
        );

        Ok(InstallResult {
            success: true,
            message: if detected {
                format!(
                    "{} installed successfully and compiler detection is ready.",
                    package
                )
            } else {
                format!(
                    "{} installed successfully. Please restart the application to detect the new installation.",
                    package
                )
            },
            needs_restart: !detected,
        })
    } else {
        Ok(InstallResult {
            success: false,
            message: format!(
                "Installation failed. Please try installing {} manually.",
                package
            ),
            needs_restart: false,
        })
    }
}

#[cfg(target_os = "macos")]
fn tectonic_install_success() -> InstallResult {
    InstallResult {
        success: true,
        message: "Tectonic is ready.".to_string(),
        needs_restart: false,
    }
}

#[cfg(target_os = "linux")]
async fn install_linux(app: &AppHandle, distribution_id: &str) -> Result<InstallResult, String> {
    let install_cmd = get_linux_install_command(distribution_id);

    if install_cmd.starts_with('#') {
        return Ok(InstallResult {
            success: false,
            message: "Could not detect package manager. Please install TeX Live manually."
                .to_string(),
            needs_restart: false,
        });
    }

    let _ = app.emit_to(
        "main",
        "latex-install-progress",
        InstallProgress {
            stage: "installing".to_string(),
            message: format!("Running: {}", install_cmd),
            progress: Some(0.1),
        },
    );

    Ok(InstallResult {
        success: false,
        message: format!(
            "Please run the following command in your terminal to install LaTeX:\n\n{}\n\nAfter installation, restart the application.",
            install_cmd
        ),
        needs_restart: true,
    })
}

/// Open the download URL for manual installation
#[tauri::command]
pub async fn latex_open_download_page(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !matches!(
        url.as_str(),
        "https://yihui.org/tinytex/"
            | "https://tectonic-typesetting.github.io/"
            | "https://miktex.org/download"
            | "https://tug.org/texlive/acquire-netinstall.html"
            | "https://tug.org/mactex/morepackages.html"
            | "https://tug.org/mactex/"
            | "https://tug.org/texlive/"
    ) {
        return Err("Unknown LaTeX download URL".into());
    }
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| format!("Failed to open URL: {}", e))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MainFileDetectionResult {
    pub main_file: Option<String>,
    pub tex_files: Vec<String>,
    pub detection_method: String,
    pub needs_user_input: bool,
    pub message: String,
}

/// Detect the main LaTeX file in a directory
#[tauri::command]
pub async fn latex_detect_main_file(
    project: tauri::State<'_, std::sync::Mutex<super::fs::ProjectState>>,
    directory: String,
    configured_main_file: Option<String>,
) -> Result<MainFileDetectionResult, String> {
    use walkdir::WalkDir;

    let directory = super::fs::require_open_project(&project, &directory)?;
    let dir_path = Path::new(&directory);
    if !dir_path.exists() {
        return Err("Directory does not exist".to_string());
    }

    if let Some(ref main_file) = configured_main_file {
        validate_relative_main_file(main_file)?;
        let main_path = super::fs::canonical_project_path(&dir_path.join(main_file), &directory)?;
        if main_path.is_file() {
            return Ok(MainFileDetectionResult {
                main_file: Some(main_file.clone()),
                tex_files: vec![main_file.clone()],
                detection_method: "configured".to_string(),
                needs_user_input: false,
                message: format!("Using configured main file: {}", main_file),
            });
        }
    }

    let mut tex_files: Vec<String> = Vec::new();
    for entry in WalkDir::new(&directory)
        .max_depth(1)
        .into_iter()
        .filter_map(|e| e.ok())
    {
        let path = entry.path();
        if entry.file_type().is_file() {
            if let Some(ext) = path.extension() {
                if ext == "tex" {
                    if let Some(name) = path.file_name() {
                        tex_files.push(name.to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    if tex_files.len() == 1 {
        let main_file = tex_files[0].clone();
        return Ok(MainFileDetectionResult {
            main_file: Some(main_file.clone()),
            tex_files,
            detection_method: "single_file".to_string(),
            needs_user_input: false,
            message: format!("Only one .tex file found: {}", main_file),
        });
    }

    if tex_files.is_empty() {
        return Ok(MainFileDetectionResult {
            main_file: None,
            tex_files: vec![],
            detection_method: "none".to_string(),
            needs_user_input: true,
            message: "No .tex files found in the project directory".to_string(),
        });
    }

    let mut candidates: Vec<(String, i32)> = Vec::new();

    for tex_file in &tex_files {
        let file_path = dir_path.join(tex_file);
        if let Ok(content) = tokio::fs::read_to_string(&file_path).await {
            let mut score = 0;

            if content.contains("\\documentclass") {
                score += 10;
            }

            if content.contains("\\begin{document}") {
                score += 5;
            }

            let lower_name = tex_file.to_lowercase();
            if lower_name == "main.tex" {
                score += 8;
            } else if lower_name == "paper.tex"
                || lower_name == "article.tex"
                || lower_name == "thesis.tex"
                || lower_name == "dissertation.tex"
            {
                score += 5;
            } else if lower_name == "report.tex" || lower_name == "document.tex" {
                score += 3;
            }

            if lower_name.starts_with("chapter") || lower_name.starts_with("section") {
                score -= 3;
            }
            if lower_name == "preamble.tex"
                || lower_name == "packages.tex"
                || lower_name == "macros.tex"
            {
                score -= 5;
            }
            if lower_name == "abstract.tex"
                || lower_name == "appendix.tex"
                || lower_name == "bibliography.tex"
            {
                score -= 3;
            }

            if score > 0 {
                candidates.push((tex_file.clone(), score));
            }
        }
    }

    candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.1));

    if !candidates.is_empty() {
        let best = &candidates[0];
        let second_best_score = candidates.get(1).map(|c| c.1).unwrap_or(0);

        if best.1 >= 10 && best.1 > second_best_score + 3 {
            return Ok(MainFileDetectionResult {
                main_file: Some(best.0.clone()),
                tex_files,
                detection_method: "auto_detected".to_string(),
                needs_user_input: false,
                message: format!(
                    "Auto-detected main file: {} (contains \\documentclass)",
                    best.0
                ),
            });
        }
    }

    let mut sorted_files = tex_files.clone();
    sorted_files.sort_by(|a, b| {
        let score_a = candidates
            .iter()
            .find(|c| &c.0 == a)
            .map(|c| c.1)
            .unwrap_or(0);
        let score_b = candidates
            .iter()
            .find(|c| &c.0 == b)
            .map(|c| c.1)
            .unwrap_or(0);
        score_b.cmp(&score_a)
    });

    Ok(MainFileDetectionResult {
        main_file: None,
        tex_files: sorted_files,
        detection_method: "ambiguous".to_string(),
        needs_user_input: true,
        message: format!(
            "Multiple .tex files found ({}). Please select the main file.",
            tex_files.len()
        ),
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn unverified_installers_require_manual_installation() {
        assert!(super::requires_manual_install("tinytex", true));
        assert!(super::requires_manual_install("tinytex", false));
        assert!(super::requires_manual_install("tectonic", true));
        assert!(!super::requires_manual_install("tectonic", false));
    }

    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn every_engine_family_gets_a_live_draft_engine() {
        use std::os::unix::fs::PermissionsExt;

        let scratch = tempfile::tempdir().unwrap();
        let texlive = scratch.path().join("texlive");
        let other = scratch.path().join("other");
        std::fs::create_dir_all(&texlive).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        for file in [
            texlive.join("latexmk"),
            texlive.join("xelatex"),
            other.join("xelatex"),
            other.join("pdflatex"),
        ] {
            std::fs::write(&file, "#!/bin/sh\necho TeX 3.14\n").unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let env_path = std::env::join_paths([&other, &texlive]).unwrap();
        let env_path = env_path.to_str().unwrap();
        let latexmk = texlive.join("latexmk");
        let latexmk = latexmk.to_str().unwrap();

        for engine in ["pdflatex", "xelatex", "lualatex"] {
            let draft = draft_engine(engine, "/bin/tex", "pdflatex", &[], None, env_path).await;
            assert_eq!(draft, Some((engine.to_string(), "/bin/tex".to_string())));
        }
        let tectonic = draft_engine("tectonic", "/bin/t", "pdflatex", &[], None, env_path).await;
        assert_eq!(
            tectonic.map(|(engine, _)| engine).as_deref(),
            Some("tectonic")
        );
        let untrusted = ["--untrusted".to_string()];
        assert!(
            draft_engine("tectonic", "/bin/t", "pdflatex", &untrusted, None, env_path)
                .await
                .is_none()
        );

        // latexmk drafts with the engine it drives, from its own distribution first.
        let (child, path) = draft_engine("latexmk", latexmk, "xelatex", &[], None, env_path)
            .await
            .unwrap();
        assert_eq!(child, "xelatex");
        assert_eq!(Path::new(&path), texlive.join("xelatex"));
        let (child, path) = draft_engine("latexmk", latexmk, "pdflatex", &[], None, env_path)
            .await
            .unwrap();
        assert_eq!(child, "pdflatex");
        assert_eq!(Path::new(&path), other.join("pdflatex"));
        let lua = draft_engine("latexmk", latexmk, "pdflatex", &[], Some("/lua"), env_path).await;
        assert_eq!(lua, Some(("lualatex".into(), "/lua".into())));
        assert!(
            draft_engine("latexmk", latexmk, "lualatex", &[], None, env_path)
                .await
                .is_none()
        );
        let custom = ["-bibtex".to_string()];
        assert!(
            draft_engine("latexmk", latexmk, "pdflatex", &custom, None, env_path)
                .await
                .is_none()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn detects_only_working_engines_and_falls_back_to_tectonic() {
        use std::os::unix::fs::PermissionsExt;

        let scratch = tempfile::tempdir().unwrap();
        let skeleton = scratch.path().join("texlive");
        let homebrew = scratch.path().join("homebrew");
        std::fs::create_dir_all(skeleton.join("pdflatex")).unwrap();
        std::fs::create_dir(&homebrew).unwrap();
        for (file, contents) in [
            (skeleton.join("xelatex"), "#!/bin/sh\nexit 1\n"),
            (skeleton.join("tectonic"), "#!/bin/sh\nexit 1\n"),
            (
                homebrew.join("tectonic"),
                "#!/bin/sh\necho Tectonic 0.17.0\n",
            ),
        ] {
            std::fs::write(&file, contents).unwrap();
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let env_path = std::env::join_paths([skeleton, homebrew.clone()]).unwrap();
        let env_path = env_path.to_str().unwrap();

        assert!(!find_compiler_on_path("pdflatex", env_path).await.available);
        assert!(!find_compiler_on_path("xelatex", env_path).await.available);
        for preferred in ["auto", "xelatex", "tectonic"] {
            let selected = resolve_installed_compiler(preferred, env_path)
                .await
                .unwrap();
            assert_eq!(selected.name, "tectonic");
            assert_eq!(selected.path.as_deref(), homebrew.join("tectonic").to_str());
            assert_eq!(selected.version.as_deref(), Some("Tectonic 0.17.0"));
        }
        assert!(resolve_installed_compiler("auto", "").await.is_none());
    }

    fn empty_status() -> LaTeXCompilersStatus {
        LaTeXCompilersStatus {
            pdflatex: CompilerInfo {
                name: "pdflatex".into(),
                path: None,
                available: false,
                version: None,
            },
            xelatex: CompilerInfo {
                name: "xelatex".into(),
                path: None,
                available: false,
                version: None,
            },
            lualatex: CompilerInfo {
                name: "lualatex".into(),
                path: None,
                available: false,
                version: None,
            },
            latexmk: CompilerInfo {
                name: "latexmk".into(),
                path: None,
                available: false,
                version: None,
            },
            tectonic: CompilerInfo {
                name: "tectonic".into(),
                path: None,
                available: false,
                version: None,
            },
        }
    }

    #[test]
    fn has_any_compiler_all_unavailable() {
        assert!(!has_any_compiler(&empty_status()));
    }

    #[test]
    fn has_any_compiler_one_available() {
        let mut status = empty_status();
        status.pdflatex.available = true;
        status.pdflatex.path = Some("/usr/bin/pdflatex".into());
        assert!(has_any_compiler(&status));

        let mut status_tec = empty_status();
        status_tec.tectonic.available = true;
        status_tec.tectonic.path = Some("/opt/homebrew/bin/tectonic".into());
        assert!(has_any_compiler(&status_tec));
    }

    #[test]
    fn build_compile_args_matches_engines() {
        assert_eq!(
            build_compile_args(
                "latexmk",
                Some("xelatex"),
                &["-shell-escape".into()],
                "main.tex"
            ),
            vec![
                "-xelatex",
                "-interaction=nonstopmode",
                "-file-line-error",
                "-synctex=1",
                "-shell-escape",
                "main.tex"
            ]
        );
        assert_eq!(
            build_compile_args("tectonic", None, &[], "paper.tex"),
            vec!["-X", "compile", "--synctex", "--keep-logs", "paper.tex"]
        );
        assert_eq!(
            build_compile_args("pdflatex", None, &[], "main.tex"),
            vec![
                "-interaction=nonstopmode",
                "-file-line-error",
                "-synctex=1",
                "main.tex"
            ]
        );
    }

    #[test]
    fn parse_latex_diagnostics_extracts_file_line_classic_and_warnings() {
        let log = "\
(./main.tex (./sections/intro.tex
./sections/intro.tex:42: Undefined control sequence.
! Missing $ inserted.
<inserted text>
                $
l.18 x_1 = 2
LaTeX Warning: Reference `fig:missing' on page 2 undefined on input line 55.
Overfull \\hbox (12.0pt too wide) in paragraph at lines 70--75
";
        let (errors, warnings) = parse_latex_diagnostics(log, "main.tex");
        assert_eq!(errors.len(), 2);
        assert_eq!(errors[0].file, "sections/intro.tex");
        assert_eq!(errors[0].line, 42);
        assert_eq!(errors[0].message, "Undefined control sequence.");
        assert_eq!(errors[1].file, "sections/intro.tex");
        assert_eq!(errors[1].line, 18);
        assert_eq!(errors[1].message, "Missing $ inserted.");

        assert_eq!(warnings.len(), 2);
        assert_eq!(warnings[0].line, 55);
        assert_eq!(warnings[1].line, 70);
    }

    #[tokio::test]
    async fn resolves_tectonic_diagnostics_for_extensionless_inputs() {
        let scratch = tempfile::tempdir().unwrap();
        let project = scratch.path();
        let work_dir = project.join("paper");
        std::fs::create_dir_all(work_dir.join("sections")).unwrap();
        std::fs::write(work_dir.join("sections/experiment.tex"), "").unwrap();
        std::fs::write(work_dir.join("appendix with spaces.tex"), "").unwrap();

        let log = r#"(article.cls)
 (sections/experiment
LaTeX Warning: Citation undefined on input line 5.
! Undefined control sequence.
l.6 unknown
error: sections/experiment:6: Undefined control sequence
warning: appendix with spaces:4: Overfull line
"#;
        let (mut errors, mut warnings) = parse_latex_diagnostics(log, "main.tex");
        project_diagnostic_paths(errors.iter_mut().chain(&mut warnings), project, &work_dir).await;

        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].file, "paper/sections/experiment.tex");
        assert_eq!(errors[0].line, 6);
        assert_eq!(warnings.len(), 2);
        assert_eq!(warnings[0].file, "paper/sections/experiment.tex");
        assert_eq!(warnings[1].file, "paper/appendix with spaces.tex");
    }

    #[test]
    fn tectonic_prefers_the_source_diagnostic_for_a_repeated_log_error() {
        let log = "\
(main.tex (article.cls
! ! LaTeX Error: File `sections/results.tex' not found..
l.11 \\input{sections/results}
error: main.tex:11: ! LaTeX Error: File `sections/results.tex' not found.
error: something bad happened inside XeTeX; its output follows:
error: the XeTeX engine had an unrecoverable error
";
        let (errors, _) = parse_latex_diagnostics(log, "main.tex");
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].file, "main.tex");
        assert_eq!(errors[0].line, 11);
        assert_eq!(
            errors[0].message,
            "! LaTeX Error: File `sections/results.tex' not found."
        );

        let (errors, _) = parse_latex_diagnostics(
            "error: the XeTeX engine had an unrecoverable error",
            "main.tex",
        );
        assert_eq!(errors.len(), 1);
    }

    #[test]
    fn parse_synctex_view_output_extracts_coordinates() {
        let sample = "\
SyncTeX result begin
Output:main.pdf
Page:3
x:120.5
y:340.25
h:108.0
v:332.0
W:240.0
H:12.5
before:
SyncTeX result end
";
        let parsed = parse_synctex_view_output(sample).unwrap();
        assert_eq!(parsed.page, 3);
        assert!((parsed.x - 120.5).abs() < 0.01);
        assert!((parsed.y - 340.25).abs() < 0.01);
        assert!((parsed.width - 240.0).abs() < 0.01);
    }

    #[test]
    fn compiler_info_serialization_roundtrip() {
        let info = CompilerInfo {
            name: "pdflatex".into(),
            path: Some("/usr/bin/pdflatex".into()),
            available: true,
            version: Some("3.14".into()),
        };
        let json = serde_json::to_string(&info).unwrap();
        let deserialized: CompilerInfo = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.name, info.name);
        assert_eq!(deserialized.path, info.path);
    }

    #[test]
    fn compilation_result_serialization_roundtrip() {
        let result = CompilationResult {
            compiler: "tectonic".into(),
            success: true,
            cancelled: false,
            exit_code: Some(0),
            pdf_path: Some("/tmp/main.pdf".into()),
            error: None,
            duration_ms: 412,
            errors: vec![],
            warnings: vec![],
        };
        let json = serde_json::to_string(&result).unwrap();
        let deserialized: CompilationResult = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.compiler, result.compiler);
        assert_eq!(deserialized.success, result.success);
        assert_eq!(deserialized.exit_code, result.exit_code);
        assert_eq!(deserialized.pdf_path, result.pdf_path);
        assert_eq!(deserialized.duration_ms, 412);
    }

    #[test]
    fn validate_relative_main_file_rejects_traversal() {
        assert!(validate_relative_main_file("main.tex").is_ok());
        assert!(validate_relative_main_file("chapters/main.tex").is_ok());
        assert!(validate_relative_main_file("../escape.tex").is_err());
        assert!(validate_relative_main_file("/etc/passwd").is_err());
    }

    #[tokio::test]
    async fn latex_clean_aux_files_removes_matching_files_and_returns_names() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path();
        tokio::fs::write(root.join("paper.tex"), "\\documentclass{article}")
            .await
            .unwrap();
        tokio::fs::write(root.join("paper.aux"), "aux")
            .await
            .unwrap();
        tokio::fs::write(root.join("paper.log"), "log")
            .await
            .unwrap();
        tokio::fs::write(root.join("other.aux"), "keep")
            .await
            .unwrap();

        let selected = dunce::canonicalize(root).unwrap();
        let mut project = super::super::fs::ProjectState::default();
        project.project_path = Some(selected.to_str().unwrap().into());
        let project = std::sync::Mutex::new(project);
        let outside = tempfile::tempdir().unwrap();
        assert!(
            clean_aux_files(&project, outside.path().to_str().unwrap(), None)
                .await
                .is_err()
        );
        let removed = clean_aux_files(
            &project,
            selected.to_str().unwrap(),
            Some("paper.tex".to_string()),
        )
        .await
        .unwrap();

        assert!(removed.contains(&"paper.aux".to_string()));
        assert!(removed.contains(&"paper.log".to_string()));
        assert!(!removed.contains(&"other.aux".to_string()));
        assert!(root.join("paper.tex").exists());
        assert!(root.join("other.aux").exists());

        // Fallback when main_file is None cleans directory aux files
        let removed_all = clean_aux_files(&project, selected.to_str().unwrap(), None)
            .await
            .unwrap();
        assert_eq!(removed_all, vec!["other.aux".to_string()]);
    }
}
