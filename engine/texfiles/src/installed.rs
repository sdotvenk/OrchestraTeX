//! An installed TeX distribution, found through `kpsewhich`.
//!
//! The engine probes many names that do not exist, so misses must be cheap. We
//! load kpathsea's `ls-R` databases once to answer "no such file" without a
//! process launch, then ask `kpsewhich` (which knows the search-path priority)
//! for names that exist. Without `ls-R` databases, as with MiKTeX, every lookup
//! goes to `kpsewhich`.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::Kind;

pub struct Installed {
    kpsewhich: PathBuf,
    /// File names present in the ls-R databases, or `None` when there are none.
    index: Option<HashSet<String>>,
}

fn find_on_path(program: &str, path_env: Option<&str>) -> Option<PathBuf> {
    let path = match path_env {
        Some(p) => std::ffi::OsString::from(p),
        None => std::env::var_os("PATH")?,
    };
    for dir in std::env::split_paths(&path) {
        for name in [program.to_string(), format!("{program}.exe")] {
            let candidate = dir.join(&name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn kpse(kpsewhich: &Path, args: &[&str]) -> Option<String> {
    let mut command = Command::new(kpsewhich);
    command
        .args(["-engine=xetex", "-progname=xelatex"])
        .args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let line = text.lines().next()?.trim().to_string();
    (!line.is_empty()).then_some(line)
}

/// Parse ls-R: file names are the lines that are not directory headers.
fn read_ls_r(path: &Path, names: &mut HashSet<String>) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    for line in text.lines() {
        if line.is_empty() || line.starts_with('%') || line.ends_with(':') {
            continue;
        }
        names.insert(line.to_string());
    }
    true
}

impl Installed {
    pub fn discover(path_env: Option<&str>) -> Result<Self, String> {
        let kpsewhich = find_on_path("kpsewhich", path_env)
            .ok_or("kpsewhich was not found on PATH; install TeX Live or MiKTeX")?;
        let mut names = HashSet::new();
        let mut any = false;
        if let Some(dirs) = kpse(&kpsewhich, &["-show-path=ls-R"]) {
            for dir in std::env::split_paths(&dirs) {
                let dir = dir.to_string_lossy().trim_start_matches("!!").to_string();
                any |= read_ls_r(&Path::new(&dir).join("ls-R"), &mut names);
            }
        }
        // TEXMFHOME is searched on disk without an ls-R database.
        if let Some(home) = kpse(&kpsewhich, &["-var-value=TEXMFHOME"]) {
            let mut stack = vec![PathBuf::from(home)];
            while let Some(dir) = stack.pop() {
                let Ok(entries) = std::fs::read_dir(&dir) else {
                    continue;
                };
                for entry in entries.flatten() {
                    if entry.path().is_dir() {
                        stack.push(entry.path());
                    } else {
                        names.insert(entry.file_name().to_string_lossy().into_owned());
                    }
                }
            }
        }
        Ok(Installed {
            kpsewhich,
            index: any.then_some(names),
        })
    }

    /// The `kpsewhich` location and the LaTeX kernel's date.
    pub fn identity(&self) -> String {
        let kernel = kpse(&self.kpsewhich, &["latex.ltx"])
            .and_then(|path| std::fs::metadata(path).ok()?.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_secs());
        format!("{}@{kernel}", self.kpsewhich.display())
    }

    pub fn find(&self, name: &str, kind: Kind) -> Option<PathBuf> {
        let leaf = Path::new(name).file_name()?.to_string_lossy();
        if let Some(index) = &self.index {
            if !index.contains(leaf.as_ref()) {
                return None;
            }
        }
        let formats: &[&str] = match kind {
            // kpathsea cannot guess the search path for TECkit mappings from the suffix.
            Kind::Tex if leaf.ends_with(".tec") => &["-format=misc fonts"],
            Kind::Tex | Kind::Other => &[""],
            Kind::Tfm => &["-format=tfm"],
            Kind::Type1 => &["-format=type1 fonts"],
            Kind::Encoding => &["-format=enc files"],
            Kind::Map => &["-format=map"],
            Kind::OpenType => &["-format=opentype fonts", "-format=truetype fonts"],
        };
        formats.iter().find_map(|format| {
            let args: Vec<&str> = [*format, name]
                .into_iter()
                .filter(|a| !a.is_empty())
                .collect();
            kpse(&self.kpsewhich, &args).map(PathBuf::from)
        })
    }
}
