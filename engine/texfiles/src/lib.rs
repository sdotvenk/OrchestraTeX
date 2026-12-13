//! TeX support files for the live engine and its PDF converter.
//!
//! Two sources are supported:
//!
//! - **Installed**: a TeX Live or MiKTeX install found through `kpsewhich`.
//! - **Bundle**: Tectonic's indexed TeX Live bundle. Files are downloaded the
//!   first time a document needs them and kept in a local cache, so nothing
//!   has to be installed and later builds work offline.
//!
//! [`Choice::Auto`] uses an installed distribution when one is on `PATH` (so a
//! user's own packages keep working) and the bundle otherwise.

mod installed;

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};

pub use installed::Installed;

/// What a lookup is for. An installed distribution searches a different path
/// for each kind; the bundle has one flat namespace and ignores it.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Kind {
    /// Anything the TeX engine asks for; the search path follows the suffix.
    Tex,
    Tfm,
    Type1,
    Encoding,
    Map,
    OpenType,
    /// Pictures and other files that are not in a TeX search path.
    Other,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Choice {
    Auto,
    Installed,
    Bundle,
}

impl Choice {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "auto" | "" => Some(Choice::Auto),
            "installed" => Some(Choice::Installed),
            "bundle" => Some(Choice::Bundle),
            _ => None,
        }
    }
}

/// Environment variable naming the source: `auto`, `installed` or `bundle`.
pub const ENV_SOURCE: &str = "ORCHESTRATEX_TEX_SOURCE";
/// Environment variable overriding the bundle URL (or a local bundle path).
pub const ENV_BUNDLE: &str = "ORCHESTRATEX_TEX_BUNDLE";
/// Environment variable naming the bundle cache directory.
pub const ENV_CACHE: &str = "ORCHESTRATEX_TEX_CACHE";

/// The TeX format version of the engine, which picks the bundle's TeX Live year.
pub const FORMAT_VERSION: u32 = 33;

#[derive(Clone, Debug)]
pub struct Options {
    pub choice: Choice,
    /// `PATH` to search for `kpsewhich`; the process `PATH` when `None`.
    pub path_env: Option<String>,
    /// Bundle URL or local bundle path; Tectonic's default bundle when `None`.
    pub bundle: Option<String>,
    /// Where downloaded bundle files are kept; Tectonic's cache when `None`.
    pub cache_dir: Option<PathBuf>,
}

impl Options {
    /// Options from [`ENV_SOURCE`], [`ENV_BUNDLE`], [`ENV_CACHE`] and `PATH`.
    pub fn from_env() -> Result<Self, String> {
        let var = |name: &str| std::env::var(name).ok().filter(|v| !v.is_empty());
        let choice = match var(ENV_SOURCE) {
            Some(value) => Choice::parse(&value)
                .ok_or(format!("{ENV_SOURCE} must be auto, installed or bundle"))?,
            None => Choice::Auto,
        };
        Ok(Options {
            choice,
            path_env: None,
            bundle: var(ENV_BUNDLE),
            cache_dir: var(ENV_CACHE).map(PathBuf::from),
        })
    }

    /// The bundle that [`TexFiles::open`] would use.
    pub fn bundle_location(&self) -> String {
        self.bundle
            .clone()
            .unwrap_or_else(|| tectonic_bundles::get_fallback_bundle_url(FORMAT_VERSION))
    }
}

enum Source {
    Installed(Installed),
    Bundle(BundleClient),
}

type Hit = Option<(PathBuf, Arc<Vec<u8>>)>;

/// Finds and reads TeX support files, caching every answer.
pub struct TexFiles {
    source: Source,
    identity: String,
    cache: Mutex<HashMap<(String, Kind), Hit>>,
}

impl TexFiles {
    pub fn open(options: &Options) -> Result<Self, String> {
        let installed = match options.choice {
            Choice::Bundle => None,
            Choice::Auto => Installed::discover(options.path_env.as_deref()).ok(),
            Choice::Installed => Some(Installed::discover(options.path_env.as_deref())?),
        };
        let (source, identity) = match installed {
            Some(installed) => {
                let identity = format!("installed:{}", installed.identity());
                (Source::Installed(installed), identity)
            }
            None => {
                let (client, digest) =
                    BundleClient::spawn(options.bundle_location(), options.cache_dir.clone())?;
                (Source::Bundle(client), format!("bundle:{digest}"))
            }
        };
        Ok(TexFiles {
            source,
            identity,
            cache: Mutex::new(HashMap::new()),
        })
    }

    /// Changes whenever the files might: the install's location and kernel
    /// date, or the bundle's digest. Formats are keyed by it.
    pub fn identity(&self) -> &str {
        &self.identity
    }

    pub fn is_bundle(&self) -> bool {
        matches!(self.source, Source::Bundle(_))
    }

    /// Read `name`: an absolute path, or a file name to find in the distribution.
    pub fn read(&self, name: &str, kind: Kind) -> Hit {
        let key = (name.to_string(), kind);
        if let Some(hit) = self.cache.lock().unwrap().get(&key) {
            return hit.clone();
        }
        let path = Path::new(name);
        let hit = if path.is_absolute() {
            // Font files that fontconfig or Core Text found by family name.
            std::fs::read(path)
                .ok()
                .map(|bytes| (path.to_path_buf(), Arc::new(bytes)))
        } else {
            match &self.source {
                Source::Installed(installed) => installed.find(name, kind).and_then(|found| {
                    let bytes = std::fs::read(&found).ok()?;
                    Some((found, Arc::new(bytes)))
                }),
                Source::Bundle(client) => {
                    // Bundles index files by bare name.
                    let leaf = path.file_name()?.to_string_lossy().into_owned();
                    // XeTeX names fonts it found without their suffix.
                    let suffixes: &[&str] = match kind {
                        Kind::OpenType if path.extension().is_none() => &[".otf", ".ttf", ".ttc"],
                        _ => &[""],
                    };
                    suffixes.iter().find_map(|suffix| {
                        let name = format!("{leaf}{suffix}");
                        let bytes = client.read(&name)?;
                        Some((PathBuf::from(format!("bundle:{name}")), Arc::new(bytes)))
                    })
                }
            }
        };
        self.cache.lock().unwrap().insert(key, hit.clone());
        hit
    }
}

type Reply = Sender<Option<Vec<u8>>>;

/// Talks to the bundle on a thread of its own: Tectonic's bundles are not
/// `Send`, and their blocking HTTP client must stay off async runtimes.
struct BundleClient {
    requests: Mutex<Sender<(String, Reply)>>,
}

impl BundleClient {
    fn spawn(location: String, cache_dir: Option<PathBuf>) -> Result<(Self, String), String> {
        let (requests, incoming) = channel::<(String, Reply)>();
        let (ready, opened) = channel::<Result<String, String>>();
        std::thread::Builder::new()
            .name("tex-bundle".into())
            .spawn(move || {
                let bundle = tectonic_bundles::detect_bundle(location.clone(), false, cache_dir);
                let mut bundle = match bundle {
                    Ok(Some(bundle)) => bundle,
                    Ok(None) => {
                        let _ = ready.send(Err(format!("{location} is not a TeX bundle")));
                        return;
                    }
                    Err(e) => {
                        let _ = ready.send(Err(format!(
                            "Could not open the TeX bundle: {e}. The first build downloads \
                             TeX files, so it needs an internet connection."
                        )));
                        return;
                    }
                };
                match bundle.get_digest() {
                    Ok(digest) => {
                        let _ = ready.send(Ok(digest.to_string()));
                    }
                    Err(e) => {
                        let _ = ready.send(Err(format!("Could not read the TeX bundle: {e}")));
                        return;
                    }
                }
                let mut status = tectonic_status_base::NoopStatusBackend::default();
                for (name, reply) in incoming {
                    let bytes = match bundle.input_open_name(&name, &mut status) {
                        tectonic_io_base::OpenResult::Ok(mut handle) => {
                            let mut bytes = Vec::new();
                            handle.read_to_end(&mut bytes).ok().map(|_| bytes)
                        }
                        _ => None,
                    };
                    let _ = reply.send(bytes);
                }
            })
            .map_err(|e| e.to_string())?;
        let digest = opened
            .recv()
            .map_err(|_| "The TeX bundle thread stopped".to_string())??;
        Ok((
            BundleClient {
                requests: Mutex::new(requests),
            },
            digest,
        ))
    }

    fn read(&self, name: &str) -> Option<Vec<u8>> {
        let (reply, answer) = channel();
        self.requests
            .lock()
            .unwrap()
            .send((name.to_string(), reply))
            .ok()?;
        answer.recv().ok().flatten()
    }
}
