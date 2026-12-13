//! A [`Resolver`] that reads project files directly and finds TeX files with
//! `kpsewhich`, caching every answer.

use crate::{FileKind, Resolver};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

type Entry = Option<(PathBuf, Arc<Vec<u8>>)>;

pub struct KpseResolver {
    root: PathBuf,
    path_env: Option<String>,
    cache: Mutex<HashMap<(String, FileKind), Entry>>,
}

impl KpseResolver {
    /// `root` is the project directory; `path_env` the `PATH` to find `kpsewhich` on.
    pub fn new(root: impl Into<PathBuf>, path_env: Option<String>) -> Self {
        KpseResolver {
            root: root.into(),
            path_env,
            cache: Mutex::new(HashMap::new()),
        }
    }

    fn kpsewhich(&self, name: &str, format: Option<&str>) -> Option<PathBuf> {
        let mut command = Command::new("kpsewhich");
        command.args(["-engine=xetex", "-progname=xelatex"]);
        if let Some(format) = format {
            command.arg(format!("-format={format}"));
        }
        command.arg(name);
        if let Some(path) = &self.path_env {
            command.env("PATH", path);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        let output = command.output().ok()?;
        let found = String::from_utf8_lossy(&output.stdout)
            .lines()
            .next()?
            .trim()
            .to_string();
        (!found.is_empty()).then(|| PathBuf::from(found))
    }

    fn find(&self, name: &str, kind: FileKind) -> Option<PathBuf> {
        let path = Path::new(name);
        if path.is_absolute() {
            return path.is_file().then(|| path.to_path_buf());
        }
        if kind == FileKind::Picture {
            let local = self.root.join(path);
            if local.is_file() {
                return Some(local);
            }
        }
        let formats: &[Option<&str>] = match kind {
            FileKind::Tfm => &[Some("tfm")],
            FileKind::Type1 => &[Some("type1 fonts")],
            FileKind::Encoding => &[Some("enc files")],
            FileKind::Map => &[Some("map")],
            FileKind::OpenType => &[Some("opentype fonts"), Some("truetype fonts")],
            FileKind::Picture => &[None],
        };
        formats.iter().find_map(|f| self.kpsewhich(name, *f))
    }
}

impl Resolver for KpseResolver {
    fn read(&self, name: &str, kind: FileKind) -> Entry {
        let key = (name.to_string(), kind);
        if let Some(hit) = self.cache.lock().unwrap().get(&key) {
            return hit.clone();
        }
        let found = self
            .find(name, kind)
            .and_then(|path| Some((path.clone(), Arc::new(std::fs::read(&path).ok()?))));
        self.cache.lock().unwrap().insert(key, found.clone());
        found
    }
}
