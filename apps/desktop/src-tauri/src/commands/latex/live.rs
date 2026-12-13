use super::{build_compile_args, find_compiler_on_path, CompilerInfo};
use serde::Deserialize;
use std::collections::{hash_map::DefaultHasher, HashMap, HashSet, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub(crate) const BUILD_DIR_PREFIX: &str = ".orchestratex-build-";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BuildMode {
    Draft,
    Full,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct SeedKey {
    pub source_structure: u64,
    pub main_file: PathBuf,
    pub binary: String,
    pub compiler: String,
    pub profile: super::profile::BuildProfile,
    pub latexmk_engine: String,
}

struct BuildArtifact {
    output: JobDirectory,
    pdf: PathBuf,
    attachment_pdf: Option<Arc<[u8]>>,
    full: bool,
    source_dir: PathBuf,
    source_hashes: HashMap<PathBuf, u64>,
    seed: Option<SeedKey>,
}

#[derive(Default)]
pub(super) struct BuildArtifacts {
    projects: HashMap<PathBuf, ProjectArtifacts>,
}

#[derive(Default)]
pub(super) struct ProjectArtifacts {
    displayed: Option<PathBuf>,
    builds: VecDeque<BuildArtifact>,
}

impl BuildArtifacts {
    pub fn seed(&self, project: &Path, key: &SeedKey) -> Option<&Path> {
        self.projects.get(project)?.seed(key)
    }

    fn artifact(&self, project: &Path, pdf: &Path) -> Option<&BuildArtifact> {
        self.projects
            .get(project)?
            .builds
            .iter()
            .find(|build| build.pdf == pdf)
    }

    pub fn attachment_pdf(&self, project: &Path, pdf: &Path) -> Result<Arc<[u8]>, String> {
        self.artifact(project, pdf)
            .ok_or("This PDF build is no longer available. Compile the document again.")?
            .attachment_pdf
            .clone()
            .ok_or_else(|| {
                "This PDF could not be captured within the 20 MB attachment limit.".into()
            })
    }

    pub fn source_dir(&self, project: &Path, pdf: &Path) -> Option<&Path> {
        self.artifact(project, pdf)
            .map(|build| build.source_dir.as_path())
    }

    pub fn full_source_hash(&self, project: &Path, pdf: &Path, source: &Path) -> Option<u64> {
        let build = self.artifact(project, pdf)?;
        build
            .full
            .then(|| build.source_hashes.get(source).copied())
            .flatten()
    }

    pub fn display(&mut self, project: &Path, pdf: PathBuf) -> Option<BuildMode> {
        self.projects.get_mut(project)?.display(pdf)
    }

    pub async fn cleanup(self) {
        for project in self.projects.into_values() {
            for artifact in project.builds {
                let _ = tokio::fs::remove_dir_all(artifact.output.path()).await;
            }
        }
    }

    pub fn project(&mut self, project: &Path) -> &mut ProjectArtifacts {
        self.projects.entry(project.to_path_buf()).or_default()
    }
}

impl ProjectArtifacts {
    pub fn seed(&self, key: &SeedKey) -> Option<&Path> {
        self.builds
            .iter()
            .rev()
            .find(|build| build.full)
            .filter(|build| build.seed.as_ref() == Some(key))
            .map(|build| build.output.path())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn publish(
        &mut self,
        output: JobDirectory,
        pdf: PathBuf,
        attachment_pdf: Option<Arc<[u8]>>,
        source_dir: PathBuf,
        source_hashes: HashMap<PathBuf, u64>,
        seed: Option<SeedKey>,
        full: bool,
    ) {
        self.builds.push_back(BuildArtifact {
            output,
            pdf,
            attachment_pdf,
            full,
            source_dir,
            source_hashes,
            seed,
        });
        self.prune();
    }

    fn display(&mut self, pdf: PathBuf) -> Option<BuildMode> {
        let build = self.builds.iter().find(|build| build.pdf == pdf)?;
        let mode = if build.full {
            BuildMode::Full
        } else {
            BuildMode::Draft
        };
        self.displayed = Some(pdf);
        self.prune();
        Some(mode)
    }

    fn prune(&mut self) {
        // A pending render and its replacement can both be using a recent result.
        // The visible document and latest export survive arbitrarily many build failures.
        let recent_start = self.builds.len().saturating_sub(2);
        let last_full = self.builds.iter().rposition(|build| build.full);
        let mut index = 0;
        self.builds.retain(|build| {
            let keep = index >= recent_start
                || last_full == Some(index)
                || self.displayed.as_ref() == Some(&build.pdf);
            index += 1;
            keep
        });
    }
}

pub(super) fn read_attachment_pdf(project: &Path, pdf: &Path) -> Result<Vec<u8>, String> {
    let relative = pdf
        .strip_prefix(project)
        .map_err(|_| "PDF is outside the project.")?;
    crate::commands::fs::read_bounded_project_file(
        project,
        relative,
        crate::commands::agent::MAX_ATTACHMENT_SIZE as u64,
    )
    .map_err(|error| format!("Could not attach this PDF build: {error}"))
}

#[cfg(test)]
mod attachment_tests {
    use super::*;

    #[tokio::test]
    async fn built_pdf_identity_survives_rebuilds_and_disk_rewrites() {
        let dir = tempfile::tempdir().unwrap();
        let project = dunce::canonicalize(dir.path()).unwrap();
        let mut artifacts = BuildArtifacts::default();
        let mut paths = Vec::new();
        for bytes in [b"%PDF-1.5 first", b"%PDF-1.5 newer"] {
            let output = JobDirectory::create(&project).await.unwrap();
            let pdf = output.path().join("paper.pdf");
            tokio::fs::write(&pdf, bytes).await.unwrap();
            artifacts.project(&project).publish(
                output,
                pdf.clone(),
                Some(read_attachment_pdf(&project, &pdf).unwrap().into()),
                project.clone(),
                HashMap::new(),
                None,
                true,
            );
            paths.push(pdf);
        }
        let first = &paths[0];
        assert!(artifacts
            .attachment_pdf(&project.join("other"), first)
            .is_err());
        tokio::fs::write(first, b"%PDF-1.5 other").await.unwrap();
        assert_eq!(
            &*artifacts.attachment_pdf(&project, first).unwrap(),
            b"%PDF-1.5 first"
        );
        assert_eq!(
            &*artifacts.attachment_pdf(&project, &paths[1]).unwrap(),
            b"%PDF-1.5 newer"
        );
    }
}

pub(super) struct JobDirectory(PathBuf);

impl JobDirectory {
    pub async fn create(project: &Path) -> Result<Self, String> {
        let path = project.join(format!("{BUILD_DIR_PREFIX}{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&path)
            .await
            .map_err(|e| e.to_string())?;
        let output = Self(path);
        tokio::fs::write(output.0.join(".gitignore"), "*\n")
            .await
            .map_err(|e| e.to_string())?;
        Ok(output)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for JobDirectory {
    fn drop(&mut self) {
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            let path = self.0.clone();
            runtime.spawn_blocking(move || {
                let _ = std::fs::remove_dir_all(path);
            });
        } else {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

pub(super) struct SourceStructure {
    pub fingerprint: u64,
    pub needs_lua: bool,
    pub source_dirs: Vec<PathBuf>,
    pub source_hashes: HashMap<PathBuf, u64>,
}

pub(super) fn source_hash(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

pub(super) fn source_structure(
    project: &Path,
    main: &Path,
    mode: BuildMode,
) -> Result<SourceStructure, String> {
    let work_dir = main.parent().ok_or("Missing TeX working directory")?;
    let main_bytes = std::fs::read(main).map_err(|e| format!("Could not read main file: {e}"))?;
    let main_source = String::from_utf8_lossy(&main_bytes);
    let main_tex = strip_comments(&main_source);
    let mut preamble_files = HashSet::new();
    collect_preamble_inputs(preamble(&main_tex), work_dir, project, &mut preamble_files);

    let mut fingerprint = DefaultHasher::new();
    preamble(&main_tex).hash(&mut fingerprint);
    let mut source_hashes = HashMap::new();
    if mode == BuildMode::Full {
        source_hashes.insert(main.to_path_buf(), source_hash(&main_bytes));
    }

    let mut needs_lua = main_source
        .lines()
        .take(20)
        .filter_map(|line| line.trim_start().strip_prefix('%'))
        .any(|line| {
            let line = line.to_ascii_lowercase();
            line.contains("!tex")
                && line.split_once('=').is_some_and(|(key, val)| {
                    key.contains("program") && matches!(val.trim(), "lualatex" | "luatex")
                })
        });
    needs_lua |= requires_lua(&main_tex);
    let mut source_dirs = HashSet::new();
    for entry in walkdir::WalkDir::new(project)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0 || !entry.file_type().is_dir() || {
                let name = entry.file_name().to_string_lossy();
                !name.starts_with('.') && name != "node_modules"
            }
        })
        .filter_map(Result::ok)
    {
        let path = entry.path();
        let extension = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let extension = extension.as_str();
        if !entry.file_type().is_file()
            || !matches!(
                extension,
                "tex" | "bib" | "sty" | "cls" | "cfg" | "bbx" | "cbx"
            )
        {
            continue;
        }
        path.hash(&mut fingerprint);
        let text = if path == main {
            main_tex.clone()
        } else {
            let Ok(bytes) = std::fs::read(path) else {
                continue;
            };
            if mode == BuildMode::Full && matches!(extension, "tex" | "sty" | "cls") {
                source_hashes.insert(path.to_path_buf(), source_hash(&bytes));
            }
            strip_comments(&String::from_utf8_lossy(&bytes))
        };
        if extension == "tex" {
            if let Some(dir) = path
                .parent()
                .and_then(|dir| dir.strip_prefix(work_dir).ok())
            {
                source_dirs.insert(dir.to_path_buf());
            }
            if preamble_files.contains(path) {
                text.hash(&mut fingerprint);
                needs_lua |= requires_lua(&text);
            }
            for (name, tail) in tex_commands(&text) {
                if matches!(
                    name,
                    "input"
                        | "include"
                        | "includeonly"
                        | "subfile"
                        | "import"
                        | "subimport"
                        | "addbibresource"
                        | "bibliography"
                        | "bibliographystyle"
                        | "usepackage"
                        | "RequirePackage"
                        | "documentclass"
                        | "ExecuteBibliographyOptions"
                ) {
                    name.hash(&mut fingerprint);
                    // These commands read a filename or an optional argument and a braced list.
                    tail.split_inclusive('}').next().hash(&mut fingerprint);
                    if matches!(name, "import" | "subimport") {
                        tail.split_inclusive('}').nth(1).hash(&mut fingerprint);
                    }
                }
            }
        } else {
            text.hash(&mut fingerprint);
        }
    }
    needs_lua.hash(&mut fingerprint);
    Ok(SourceStructure {
        fingerprint: fingerprint.finish(),
        needs_lua,
        source_dirs: source_dirs.into_iter().collect(),
        source_hashes,
    })
}

fn strip_comments(source: &str) -> String {
    let mut output = String::with_capacity(source.len());
    for line in source.lines() {
        let mut escaped = false;
        for c in line.chars() {
            if c == '%' && !escaped {
                break;
            }
            output.push(c);
            escaped = c == '\\' && !escaped;
        }
        output.push('\n');
    }
    output
}

fn preamble(source: &str) -> &str {
    for (index, rest) in source
        .match_indices("\\begin")
        .map(|(i, _)| (i, &source[i + 6..]))
    {
        if rest.trim_start().starts_with("{document}") {
            return &source[..index];
        }
    }
    source
}

fn tex_commands(source: &str) -> impl Iterator<Item = (&str, &str)> {
    source.split('\\').skip(1).map(|part| {
        let end = part
            .find(|c: char| !c.is_ascii_alphabetic())
            .unwrap_or(part.len());
        part.split_at(end)
    })
}

fn collect_preamble_inputs(
    text: &str,
    work_dir: &Path,
    project: &Path,
    visited: &mut HashSet<PathBuf>,
) {
    for (command, tail) in tex_commands(text) {
        if !matches!(command, "input" | "include") {
            continue;
        }
        let argument = tail.trim_start();
        let name = if let Some(braced) = argument.strip_prefix('{') {
            braced.split_once('}').map(|(name, _)| name)
        } else {
            argument.split_whitespace().next()
        };
        let Some(name) = name.filter(|name| !name.is_empty()) else {
            continue;
        };
        let mut path = work_dir.join(name);
        if path.extension().is_none() {
            path.set_extension("tex");
        }
        let Ok(path) = dunce::canonicalize(path) else {
            continue;
        };
        if path.starts_with(project) && visited.insert(path.clone()) {
            if let Ok(source) = std::fs::read_to_string(path) {
                collect_preamble_inputs(&strip_comments(&source), work_dir, project, visited);
            }
        }
    }
}

fn requires_lua(source: &str) -> bool {
    let has_engine_branch = ["\\ifluatex", "\\ifLuaTeX", "\\ifdefined", "\\ifx"]
        .iter()
        .any(|test| source.contains(test));
    tex_commands(source).any(|(name, tail)| {
        name == "RequireLuaTeX"
            || (!has_engine_branch && matches!(name, "directlua" | "latelua"))
            || (matches!(name, "usepackage" | "RequirePackage" | "documentclass")
                && tail
                    .split_once('{')
                    .and_then(|(_, tail)| tail.split_once('}'))
                    .is_some_and(|(names, _)| {
                        names.split(',').map(str::trim).any(|package| {
                            matches!(
                                package,
                                "luacode"
                                    | "luatexbase"
                                    | "luaotfload"
                                    | "luatexja"
                                    | "luatexja-fontspec"
                            ) || package.starts_with("ltj")
                        })
                    }))
    })
}

pub(super) async fn system_lua_pair(env_path: &str) -> Option<(CompilerInfo, CompilerInfo)> {
    // Pin latexmk and its LuaLaTeX child to the same TeX distribution.
    let (latexmk, lualatex) = tokio::join!(
        find_compiler_on_path("latexmk", env_path),
        find_compiler_on_path("lualatex", env_path)
    );
    let mk_dir = Path::new(latexmk.path.as_ref()?).parent()?;
    let lua_dir = Path::new(lualatex.path.as_ref()?).parent()?;
    (mk_dir == lua_dir).then_some((latexmk, lualatex))
}

fn is_seed_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            matches!(
                ext,
                "aux" | "bbl" | "toc" | "out" | "lof" | "lot" | "nav" | "snm" | "bcf" | "brf"
            ) || path
                .file_name()
                .is_some_and(|name| name.to_string_lossy().ends_with(".run.xml"))
        })
}

pub(super) fn stage_seed(
    source: &Path,
    output: &Path,
    work_dir: &Path,
) -> Result<Vec<String>, String> {
    let mut hide = Vec::new();
    for entry in walkdir::WalkDir::new(source) {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().is_file() || !is_seed_file(entry.path()) {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|e| e.to_string())?;
        let target = output.join(relative);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::copy(entry.path(), target).map_err(|e| e.to_string())?;
        // Tectonic looks in the source directory before its supplemental search path.
        if work_dir.join(relative).is_file() {
            hide.push(relative.to_string_lossy().replace('\\', "/"));
        }
    }
    Ok(hide)
}

pub(super) fn build_args(
    engine: &str,
    latexmk_engine: &str,
    profile: &super::profile::BuildProfile,
    file_name: &str,
    output: &Path,
    mode: BuildMode,
    hidden_aux: &[String],
) -> Vec<String> {
    let mut args = build_compile_args(
        engine,
        Some(latexmk_engine),
        &profile.custom_args,
        file_name,
    );
    let source = args.pop().expect("compile args include the input file");
    if engine == "tectonic" {
        args.extend([
            "--keep-intermediates".into(),
            "--outdir".into(),
            output.to_string_lossy().into_owned(),
        ]);
        if mode == BuildMode::Draft {
            args.extend(["--reruns".into(), "0".into()]);
            if !profile.custom_args.iter().any(|arg| arg == "--untrusted") {
                args.extend(["-Z".into(), format!("search-path={}", output.display())]);
                for path in hidden_aux {
                    args.extend(["--hide".into(), path.clone()]);
                }
            }
        }
    } else {
        if engine == "latexmk" {
            args.insert(0, "-norc".to_owned());
        }
        args.push(format!("-output-directory={}", output.display()));
        args.push(if profile.shell_escape {
            "-shell-escape".into()
        } else {
            "-no-shell-escape".into()
        });
    }
    // Treat a leading dash in a project filename as a filename.
    args.push(if source.starts_with('-') {
        format!("./{source}")
    } else {
        source
    });
    args
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn body_edits_keep_seed_eligibility_but_change_the_comment_source_hash() {
        let project = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(project.path()).unwrap();
        let main = root.join("main.tex");
        let setup = root.join("setup.tex");
        let chapter = root.join("chapter.tex");
        let bib = root.join("references.bib");
        std::fs::write(
            &main,
            r"\documentclass{article}
\input{setup}
\begin {document}
\input{chapter}
\addbibresource{references.bib}
\end{document}",
        )
        .unwrap();
        std::fs::write(&setup, "\\newcommand{\\thing}{One}\n").unwrap();
        std::fs::write(&bib, "@article{first, title={First}}").unwrap();
        std::fs::write(&chapter, "Original content.").unwrap();
        let full = source_structure(&root, &main, BuildMode::Full).unwrap();

        std::fs::write(&chapter, "Updated content.").unwrap();
        let updated = source_structure(&root, &main, BuildMode::Full).unwrap();
        assert_eq!(updated.fingerprint, full.fingerprint);
        assert_ne!(
            updated.source_hashes[&chapter],
            full.source_hashes[&chapter]
        );

        std::fs::write(&chapter, "Updated content. \\input{extra}").unwrap();
        let includes = source_structure(&root, &main, BuildMode::Draft).unwrap();
        assert_ne!(includes.fingerprint, full.fingerprint);
        std::fs::write(&chapter, "Updated content.").unwrap();

        std::fs::write(&setup, "\\newcommand{\\thing}{Two}\n").unwrap();
        let preamble = source_structure(&root, &main, BuildMode::Draft).unwrap();
        assert_ne!(preamble.fingerprint, full.fingerprint);
        std::fs::write(&setup, "\\newcommand{\\thing}{One}\n").unwrap();

        std::fs::write(&bib, "@article{first, title={Updated}}").unwrap();
        let bibliography = source_structure(&root, &main, BuildMode::Draft).unwrap();
        assert_ne!(bibliography.fingerprint, full.fingerprint);
    }

    #[test]
    fn stage_seed_preserves_nested_aux_and_tracks_project_files_that_shadow_it() {
        let project = tempfile::tempdir().unwrap();
        let seed = project.path().join("full");
        let draft = project.path().join("draft");
        std::fs::create_dir_all(seed.join("chapters")).unwrap();
        std::fs::create_dir(&draft).unwrap();
        std::fs::write(seed.join("main.aux"), "valid cross-reference").unwrap();
        std::fs::write(seed.join("chapters/chapter.aux"), "valid include").unwrap();
        std::fs::write(seed.join("main.pdf"), "previous PDF").unwrap();
        std::fs::write(project.path().join("main.aux"), "stale cross-reference").unwrap();

        let hidden = stage_seed(&seed, &draft, project.path()).unwrap();
        assert_eq!(hidden, ["main.aux"]);
        assert_eq!(
            std::fs::read_to_string(draft.join("main.aux")).unwrap(),
            "valid cross-reference"
        );
        assert!(draft.join("chapters/chapter.aux").is_file());
        assert!(!draft.join("main.pdf").exists());
    }

    #[test]
    fn distinguishes_required_lua_from_typical_engine_conditionals() {
        assert!(requires_lua(r"\usepackage{luacode}"));
        assert!(requires_lua(r"\directlua{tex.print('Lua required')}"));
        assert!(!requires_lua(
            r"\ifluatex\directlua{tex.print('Optional')}\fi"
        ));
        assert!(!requires_lua(r"\usepackage{fontspec}"));
    }
}
