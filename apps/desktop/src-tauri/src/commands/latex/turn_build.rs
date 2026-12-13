use super::{live, profile, LatexDiagnostic};
use crate::commands::{agent, checkpoints, proposal_scratch as scratch};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, Semaphore};

const MAX_LOG: u64 = 1024 * 1024;
const MAX_ITEMS: usize = 150;
const TIMEOUT: Duration = Duration::from_secs(35);
static WORKER: Semaphore = Semaphore::const_new(1);
static QUEUE: Semaphore = Semaphore::const_new(8);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Issue {
    #[serde(flatten)]
    diagnostic: LatexDiagnostic,
    kind: IssueKind,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum IssueKind {
    Error,
    Warning,
    Reference,
    Citation,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct BibEntry {
    file: String,
    line: u32,
    #[serde(skip)]
    fingerprint: u64,
}

#[derive(Clone)]
struct Snapshot {
    success: bool,
    issues: Vec<Issue>,
    bibliography: BTreeMap<(String, String), BibEntry>,
    pages: Option<u32>,
    inputs: Option<HashSet<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BibChange {
    key: String,
    change: &'static str,
    #[serde(flatten)]
    entry: BibEntry,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnBuildResult {
    success: bool,
    new_issues: Vec<Issue>,
    fixed_issues: Vec<Issue>,
    bibliography: Vec<BibChange>,
    before_pages: Option<u32>,
    after_pages: Option<u32>,
}

type CacheKey = (String, String, String);
static CACHE: Mutex<VecDeque<(CacheKey, Snapshot)>> = Mutex::const_new(VecDeque::new());

fn broken_target(message: &str) -> Option<(IssueKind, &str)> {
    let words = [
        ("Reference", IssueKind::Reference),
        ("Citation", IssueKind::Citation),
        ("reference", IssueKind::Reference),
        ("citation", IssueKind::Citation),
    ];
    for (word, kind) in words {
        if let Some((_, tail)) = message.split_once(word) {
            let tail = tail.trim_start();
            if let Some(key) = tail
                .strip_prefix(['`', '\''])
                .and_then(|value| value.split_once('\''))
                .map(|(key, _)| key)
                .filter(|_| message.contains("undefined") || message.contains("not found"))
            {
                return Some((kind, key));
            }
        }
    }
    None
}

fn issue(diagnostic: LatexDiagnostic) -> Option<Issue> {
    let message = &diagnostic.message;
    if message.contains("There were undefined references")
        || message.contains("There were undefined citations")
    {
        return None;
    }
    let kind = broken_target(message)
        .map(|(kind, _)| kind)
        .unwrap_or_else(|| {
            if diagnostic.severity == "error" {
                IssueKind::Error
            } else {
                IssueKind::Warning
            }
        });
    Some(Issue { diagnostic, kind })
}

fn issue_identity(issue: &Issue) -> (IssueKind, &str, &str) {
    let message = issue.diagnostic.message.as_str();
    let text = broken_target(message).map_or_else(
        || {
            let text = message.strip_prefix("LaTeX Warning: ").unwrap_or(message);
            let text = text.rsplit_once(" on input line ").map_or(text, |(m, _)| m);
            text.rsplit_once(" at lines ").map_or(text, |(m, _)| m)
        },
        |(_, key)| key,
    );
    (issue.kind, &issue.diagnostic.file, text)
}

fn difference(before: &[Issue], after: &[Issue]) -> Vec<Issue> {
    let mut matched = vec![false; before.len()];
    after
        .iter()
        .filter(|item| {
            if let Some(index) = before.iter().enumerate().position(|(index, previous)| {
                !matched[index] && issue_identity(previous) == issue_identity(item)
            }) {
                matched[index] = true;
                false
            } else {
                true
            }
        })
        .cloned()
        .collect()
}

fn compare(before: &Snapshot, after: &Snapshot) -> TurnBuildResult {
    let mut bibliography = Vec::new();
    for (id, entry) in &after.bibliography {
        let change = match before.bibliography.get(id) {
            Some(previous) if previous.fingerprint == entry.fingerprint => continue,
            Some(_) => "edited",
            None => "added",
        };
        bibliography.push(BibChange {
            key: id.1.clone(),
            change,
            entry: entry.clone(),
        });
    }
    for (id, entry) in &before.bibliography {
        if !after.bibliography.contains_key(id) {
            bibliography.push(BibChange {
                key: id.1.clone(),
                change: "removed",
                entry: entry.clone(),
            });
        }
    }
    bibliography.truncate(MAX_ITEMS);
    TurnBuildResult {
        success: after.success,
        new_issues: difference(&before.issues, &after.issues),
        // With a failed build, later warnings might simply be unreached.
        fixed_issues: if after.success {
            difference(&after.issues, &before.issues)
        } else {
            Vec::new()
        },
        bibliography,
        before_pages: before.pages,
        after_pages: after.pages,
    }
}

fn bib_entries(file: &str, source: &str) -> impl Iterator<Item = ((String, String), BibEntry)> {
    // Entry headers start on their own line. Keep the body for field-level changes.
    let mut headers = Vec::new();
    let mut offset = 0;
    for (index, line) in source.split_inclusive('\n').enumerate() {
        if let Some((kind, body)) = line
            .trim_start()
            .strip_prefix('@')
            .and_then(|value| value.split_once(['{', '(']))
        {
            let kind = kind.trim().to_ascii_lowercase();
            let key = body.split_once(',').map(|(key, _)| key.trim());
            if let Some(key) =
                key.filter(|key| !key.is_empty() && !key.contains(char::is_whitespace))
            {
                if !matches!(kind.as_str(), "string" | "preamble" | "comment") {
                    headers.push((offset, index as u32 + 1, key));
                }
            }
        }
        offset += line.len();
    }
    let mut entries = Vec::new();
    for (index, &(start, line, key)) in headers.iter().enumerate() {
        let end = headers
            .get(index + 1)
            .map_or(source.len(), |header| header.0);
        entries.push((
            (file.to_owned(), key.to_owned()),
            BibEntry {
                file: file.to_owned(),
                line,
                fingerprint: live::source_hash(
                    source[start..end]
                        .lines()
                        .map(str::trim)
                        .filter(|line| !line.is_empty() && !line.starts_with('%'))
                        .collect::<Vec<_>>()
                        .join("\n")
                        .as_bytes(),
                ),
            },
        ));
    }
    entries.into_iter()
}

async fn read_limited(path: PathBuf) -> String {
    let mut bytes = Vec::new();
    if let Ok(file) = tokio::fs::File::open(path).await {
        let _ = file.take(MAX_LOG).read_to_end(&mut bytes).await;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

fn page_count(log: &str) -> Option<u32> {
    log.lines().rev().find_map(|line| {
        let (_, tail) = line.split_once("Output written on ")?;
        let (_, count) = tail.rsplit_once(" (")?;
        let (count, suffix) = count.split_once(' ')?;
        suffix
            .starts_with("page")
            .then(|| count.parse().ok())
            .flatten()
    })
}

async fn run(
    binary: &str,
    env_path: &str,
    work_dir: &Path,
    args: Vec<String>,
) -> Result<(bool, String), String> {
    let mut child = super::command(binary)
        .current_dir(work_dir)
        .args(args)
        .env("PATH", env_path)
        .kill_on_drop(true)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    let stderr = child.stderr.take().ok_or("Missing compiler output")?;
    let capture = async {
        let mut bytes = Vec::new();
        let mut limited = stderr.take(MAX_LOG);
        limited.read_to_end(&mut bytes).await?;
        tokio::io::copy(&mut limited.into_inner(), &mut tokio::io::sink()).await?;
        Ok::<_, std::io::Error>(bytes)
    };
    let (status, bytes) =
        tokio::try_join!(child.wait(), capture).map_err(|error| error.to_string())?;
    Ok((
        status.success(),
        String::from_utf8_lossy(&bytes).into_owned(),
    ))
}

async fn build_inputs(root: &Path, work_dir: &Path, rules: PathBuf) -> Option<HashSet<String>> {
    let contents = read_limited(rules).await;
    // Tectonic emits one make rule. For filenames the rule cannot be decoded
    // unambiguously, keep the build tied to its exact tree.
    let (_, inputs) = contents.lines().next()?.rsplit_once(" :")?;
    let mut paths = HashSet::new();
    for input in inputs.split_whitespace() {
        let path = tokio::fs::canonicalize(work_dir.join(input)).await.ok()?;
        let relative = path.strip_prefix(root).ok()?.to_str()?.replace('\\', "/");
        paths.insert(relative);
    }
    (!paths.is_empty()).then_some(paths)
}

async fn only_unrelated_edits(
    checkout: &Path,
    before: &str,
    after: &str,
    inputs: &HashSet<String>,
) -> bool {
    let Ok(output) = scratch::git(
        checkout,
        &[
            "diff",
            "--name-status",
            "--no-renames",
            "-z",
            before,
            after,
            "--",
        ],
    )
    .await
    else {
        return false;
    };
    let Ok(output) = std::str::from_utf8(&output) else {
        return false;
    };
    let mut fields = output.split_terminator('\0');
    while let Some(status) = fields.next() {
        let Some(path) = fields.next() else {
            return false;
        };
        let extension = Path::new(path).extension().and_then(|ext| ext.to_str());
        if status != "M"
            || !matches!(extension, Some("md" | "txt" | "json"))
            || inputs.contains(path)
        {
            return false;
        }
    }
    true
}

async fn build(
    checkout: &str,
    revision: &str,
    cache: &Path,
    main_file: &str,
    binary: &str,
    env_path: &str,
    prior: Option<(&str, &Snapshot)>,
) -> Result<Snapshot, String> {
    let tree = scratch::git(
        Path::new(checkout),
        &["rev-parse", &format!("{revision}^{{tree}}")],
    )
    .await?;
    let key = (
        checkout.to_owned(),
        main_file.to_owned(),
        String::from_utf8_lossy(&tree).into_owned(),
    );
    if let Some((_, snapshot)) = CACHE.lock().await.iter().find(|(entry, _)| entry == &key) {
        return Ok(snapshot.clone());
    }
    if let Some((previous_revision, snapshot)) = prior {
        if let Some(inputs) = &snapshot.inputs {
            if only_unrelated_edits(Path::new(checkout), previous_revision, revision, inputs).await
            {
                cache_snapshot(key, snapshot).await;
                return Ok(snapshot.clone());
            }
        }
    }
    let source = scratch::materialize_commit(checkout, revision, cache).await?;
    let root = source.path();
    let main = root.join(main_file);
    if !tokio::fs::metadata(&main)
        .await
        .is_ok_and(|metadata| metadata.is_file())
    {
        return Err("The main file is missing from this version".into());
    }
    let output = root.join(format!(".turn-output-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&output)
        .await
        .map_err(|error| error.to_string())?;
    let name = main
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("Invalid main file")?;
    let work_dir = main.parent().ok_or("Invalid main file")?;
    let profile = profile::BuildProfile {
        custom_args: vec!["--untrusted".into(), "--only-cached".into()],
        ..Default::default()
    };
    let args = |mode| live::build_args("tectonic", "pdflatex", &profile, name, &output, mode, &[]);
    let base = output.join(name);
    let rules = output.join("inputs.mk");
    let mut full_args = args(super::BuildMode::Full);
    full_args.splice(
        2..2,
        [
            "--makefile-rules".into(),
            rules.to_string_lossy().into_owned(),
        ],
    );
    let (seed_ok, mut stderr) = run(binary, env_path, work_dir, full_args).await?;
    let mut log = read_limited(base.with_extension("log")).await;
    let mut success = seed_ok;
    if seed_ok {
        // Untrusted Tectonic ignores extra search paths. This workspace is disposable.
        let seed = output.clone();
        let working = work_dir.to_path_buf();
        tokio::task::spawn_blocking(move || live::stage_seed(&seed, &working, &working))
            .await
            .map_err(|error| error.to_string())??;
        (success, stderr) = run(binary, env_path, work_dir, args(super::BuildMode::Draft)).await?;
        log = read_limited(base.with_extension("log")).await;
    }
    let pages = success.then(|| page_count(&log)).flatten();
    let (errors, warnings) = super::parse_latex_diagnostics(&format!("{log}\n{stderr}"), name);
    let mut diagnostics: Vec<_> = errors.into_iter().chain(warnings).take(MAX_ITEMS).collect();
    super::project_diagnostic_paths(diagnostics.iter_mut(), root, work_dir).await;
    for diagnostic in &mut diagnostics {
        if Path::new(&diagnostic.file).is_absolute() {
            diagnostic.file.clear();
            diagnostic.line = 0;
        }
    }
    let mut issues: Vec<Issue> = Vec::new();
    for current in diagnostics.into_iter().filter_map(issue) {
        if !issues.iter().any(|prev| {
            prev.diagnostic.line == current.diagnostic.line
                && issue_identity(prev) == issue_identity(&current)
        }) {
            issues.push(current);
        }
    }
    let bibliography = bibliography(root).await;
    let inputs = if success {
        build_inputs(root, work_dir, rules).await
    } else {
        None
    };
    let snapshot = Snapshot {
        success,
        issues,
        bibliography,
        pages,
        inputs,
    };
    cache_snapshot(key, &snapshot).await;
    Ok(snapshot)
}

async fn cache_snapshot(key: CacheKey, snapshot: &Snapshot) {
    let mut cache = CACHE.lock().await;
    if cache.len() >= 16 {
        cache.pop_front();
    }
    cache.push_back((key, snapshot.clone()));
}

async fn bibliography(root: &Path) -> BTreeMap<(String, String), BibEntry> {
    let root = root.to_path_buf();
    tokio::task::spawn_blocking(move || {
        walkdir::WalkDir::new(&root)
            .sort_by_file_name()
            .into_iter()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry.file_type().is_file()
                    && entry
                        .path()
                        .extension()
                        .is_some_and(|ext| ext.eq_ignore_ascii_case("bib"))
            })
            .take(32)
            .flat_map(|entry| {
                use std::io::Read;
                let mut bytes = Vec::new();
                if let Ok(file) = std::fs::File::open(entry.path()) {
                    let _ = file.take(MAX_LOG).read_to_end(&mut bytes);
                }
                let file = entry
                    .path()
                    .strip_prefix(&root)
                    .unwrap_or(entry.path())
                    .to_string_lossy()
                    .replace('\\', "/");
                bib_entries(&file, &String::from_utf8_lossy(&bytes))
                    .take(1000)
                    .collect::<Vec<_>>()
            })
            .take(2000)
            .collect()
    })
    .await
    .unwrap_or_default()
}

async fn turn_checkout(
    app: &AppHandle,
    project_path: &str,
    thread_id: &str,
) -> Result<PathBuf, String> {
    let project = crate::commands::fs::require_open_project(&app.state(), project_path)?;
    let store = app
        .state::<agent::AgentManagerState>()
        .get_store(app)
        .await?;
    let summary = store
        .get_thread_summary(&project, thread_id)
        .await?
        .ok_or("Thread unavailable")?;
    summary.provider_id.require_enabled()?;
    store.workspace_root(&project, &summary)
}

pub(crate) async fn turn_build_checkpoints(
    checkout: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<Option<[String; 2]>, String> {
    let Some(before) =
        checkpoints::find_turn_checkpoint(checkout, thread_id, message_id, "before").await?
    else {
        return Ok(None);
    };
    Ok(
        checkpoints::find_turn_checkpoint(checkout, thread_id, message_id, "after")
            .await?
            .map(|after| [before, after]),
    )
}

#[tauri::command]
pub async fn latex_verify_turn(
    app: AppHandle,
    project_path: String,
    thread_id: String,
    message_id: String,
    main_file: String,
) -> Result<Option<TurnBuildResult>, String> {
    super::validate_relative_main_file(&main_file)?;
    let _queued = QUEUE
        .try_acquire()
        .map_err(|_| "Too many builds are waiting")?;
    let _worker = WORKER.acquire().await.map_err(|_| "Build unavailable")?;
    tokio::time::timeout(TIMEOUT, async {
        let checkout = turn_checkout(&app, &project_path, &thread_id).await?;
        let checkout = checkout.to_str().ok_or("Invalid project directory")?;
        let Some([before, after]) =
            turn_build_checkpoints(checkout, &thread_id, &message_id).await?
        else {
            return Ok(None);
        };
        let env_path = super::build_tex_env_path();
        let binary = super::find_compiler_on_path("tectonic", &env_path)
            .await
            .path
            .ok_or("Tectonic is required to check this build")?;
        let cache = app
            .path()
            .app_cache_dir()
            .map_err(|error| error.to_string())?
            .join("proposal-previews");
        tokio::fs::create_dir_all(&cache)
            .await
            .map_err(|error| error.to_string())?;
        let baseline = build(
            checkout, &before, &cache, &main_file, &binary, &env_path, None,
        )
        .await?;
        let ending = build(
            checkout,
            &after,
            &cache,
            &main_file,
            &binary,
            &env_path,
            Some((&before, &baseline)),
        )
        .await?;
        Ok(Some(compare(&baseline, &ending)))
    })
    .await
    .map_err(|_| "The build check took too long")?
}

#[tauri::command]
pub async fn latex_turn_source(
    app: AppHandle,
    project_path: String,
    thread_id: String,
    message_id: String,
    file: String,
    line: u32,
    before: bool,
) -> Result<String, String> {
    super::validate_relative_main_file(&file)?;
    let checkout = turn_checkout(&app, &project_path, &thread_id).await?;
    let directory = checkout.to_str().ok_or("Invalid project directory")?;
    let phase = if before { "before" } else { "after" };
    let revision = checkpoints::resolve_proposal_turn(
        directory,
        &thread_id,
        &checkpoints::turn_checkpoint_id(&message_id, phase),
        phase,
    )
    .await?;
    let object = format!("{revision}:{file}");
    let mut child = super::command("git")
        .args(["cat-file", "blob", &object])
        .current_dir(checkout)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .ok_or("Source is unavailable")?
        .take(MAX_LOG + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_LOG || !child.wait().await.is_ok_and(|status| status.success()) {
        return Err("Source is unavailable for this version".into());
    }
    let start = line.saturating_sub(3) as usize;
    let lines = std::str::from_utf8(&bytes).map_err(|error| error.to_string())?;
    let excerpt = lines
        .lines()
        .enumerate()
        .skip(start)
        .take(5)
        .map(|(index, value)| {
            format!(
                "{} {:>5}  {}",
                if index + 1 == line as usize { ">" } else { " " },
                index + 1,
                value.chars().take(400).collect::<String>()
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    if excerpt.is_empty() {
        Err("Source line is unavailable".into())
    } else {
        Ok(excerpt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn issue_at(message: &str, line: u32, severity: &str) -> Issue {
        issue(LatexDiagnostic {
            file: "main.tex".into(),
            message: message.into(),
            line,
            severity: severity.into(),
        })
        .unwrap()
    }

    #[test]
    fn identifies_missing_refs_and_citations_without_counting_summary_warnings() {
        assert!(matches!(
            broken_target(
                "LaTeX Warning: Reference `fig:plot' on page 1 undefined on input line 18."
            ),
            Some((IssueKind::Reference, "fig:plot"))
        ));
        assert!(matches!(
            broken_target(
                "Package natbib Warning: Citation `smith2020' on page 2 undefined on input line 4."
            ),
            Some((IssueKind::Citation, "smith2020"))
        ));
        assert!(broken_target("LaTeX Warning: Citation labels may have changed.").is_none());
        assert!(issue(LatexDiagnostic {
            file: "main.tex".into(),
            message: "LaTeX Warning: There were undefined references.".into(),
            line: 0,
            severity: "warning".into(),
        })
        .is_none());
    }

    #[test]
    fn compares_occurrences_without_treating_line_movement_as_a_change() {
        let before = Snapshot {
            success: true,
            issues: vec![
                issue_at("LaTeX Warning: Overfull box on input line 7.", 7, "warning"),
                issue_at("Citation `old' undefined on input line 10.", 10, "warning"),
            ],
            bibliography: bib_entries("refs.bib", "@article{old, title={Old}}").collect(),
            pages: Some(1),
            inputs: None,
        };
        let mut after = Snapshot {
            success: true,
            issues: vec![
                issue_at("LaTeX Warning: Overfull box on input line 8.", 8, "warning"),
                issue_at("LaTeX Warning: Overfull box on input line 9.", 9, "warning"),
                issue_at(
                    "Reference `fig:new' undefined on input line 12.",
                    12,
                    "warning",
                ),
            ],
            bibliography: bib_entries("refs.bib", "@article{new, title={New}}").collect(),
            pages: Some(2),
            inputs: None,
        };
        let changes = compare(&before, &after);
        assert_eq!(changes.new_issues.len(), 2);
        assert_eq!(changes.new_issues[0].diagnostic.line, 9);
        assert_eq!(changes.fixed_issues.len(), 1);
        assert!(matches!(changes.fixed_issues[0].kind, IssueKind::Citation));
        assert_eq!(changes.bibliography.len(), 2);
        assert_eq!(changes.bibliography[0].change, "added");
        assert_eq!(changes.bibliography[1].change, "removed");
        assert_eq!(
            (changes.before_pages, changes.after_pages),
            (Some(1), Some(2))
        );
        after.success = false;
        after.issues = vec![issue_at("Undefined control sequence.", 1, "error")];
        let failed = compare(&before, &after);
        assert!(failed.fixed_issues.is_empty());
        assert!(matches!(failed.new_issues[0].kind, IssueKind::Error));
    }
}
