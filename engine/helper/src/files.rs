//! Finding TeX files in the user's installed distribution.
//!
//! The engine probes many names that do not exist, so misses must be cheap. We
//! load kpathsea's `ls-R` databases once to answer "no such file" without a
//! process launch, then ask `kpsewhich` (which knows the search-path priority)
//! for names that exist. Results are cached for the session. Without `ls-R`
//! databases, as with MiKTeX, every first lookup goes to `kpsewhich`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

pub struct TexFiles {
    kpsewhich: PathBuf,
    /// File names present in the ls-R databases, or `None` when there are none.
    index: Option<HashSet<String>>,
    resolved: HashMap<String, Option<Arc<Mutex<Vec<u8>>>>>,
}

fn find_on_path(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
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

impl TexFiles {
    pub fn discover() -> Result<Self, String> {
        let kpsewhich = find_on_path("kpsewhich")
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
        Ok(TexFiles {
            kpsewhich,
            index: any.then_some(names),
            resolved: HashMap::new(),
        })
    }

    /// Contents of a distribution file, or `None` if it does not exist.
    pub fn read(&mut self, name: &str) -> Option<Arc<Mutex<Vec<u8>>>> {
        if let Some(hit) = self.resolved.get(name) {
            return hit.clone();
        }
        let result = self.lookup(name).and_then(|path| std::fs::read(path).ok());
        let result = result.map(|bytes| Arc::new(Mutex::new(bytes)));
        self.resolved.insert(name.to_string(), result.clone());
        result
    }

    fn lookup(&self, name: &str) -> Option<PathBuf> {
        let path = Path::new(name);
        if path.is_absolute() {
            // Font files that fontconfig found by family name.
            return path.is_file().then(|| path.to_path_buf());
        }
        let leaf = path.file_name()?.to_string_lossy();
        if let Some(index) = &self.index {
            if !index.contains(leaf.as_ref()) {
                return None;
            }
        }
        // kpathsea cannot guess the search path for TECkit mappings from the suffix.
        if leaf.ends_with(".tec") {
            return kpse(&self.kpsewhich, &["-format=misc fonts", name]).map(PathBuf::from);
        }
        kpse(&self.kpsewhich, &[name]).map(PathBuf::from)
    }
}
