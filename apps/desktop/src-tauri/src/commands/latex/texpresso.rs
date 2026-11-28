//! Discovery and supervision for the independently installed TeXpresso runtime.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexpressoStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub svg: bool,
    pub parent_watch: bool,
    pub reason: Option<String>,
}

async fn probe(path: &Path, arg: &str, env_path: &str) -> Result<Vec<u8>, String> {
    let path = path
        .to_str()
        .ok_or("Executable path must be valid Unicode")?;
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        super::super::util::command(path)
            .arg(arg)
            .env("PATH", env_path)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| "TeXpresso probe timed out".to_string())?
    .map_err(|e| format!("Could not run TeXpresso: {e}"))?;
    if !result.status.success() {
        return Err(format!("TeXpresso {arg} probe failed"));
    }
    Ok(result.stdout)
}

async fn candidate(configured_path: Option<String>, env_path: &str) -> Option<PathBuf> {
    if let Some(path) = configured_path.filter(|p| !p.trim().is_empty()) {
        let path = PathBuf::from(path);
        return (path.is_absolute() && super::is_executable(&path).await).then_some(path);
    }
    for directory in std::env::split_paths(env_path).filter(|p| p.is_absolute()) {
        let path = directory.join("texpresso");
        if super::is_executable(&path).await {
            return Some(path);
        }
    }
    None
}

#[tauri::command]
pub async fn latex_detect_texpresso(configured_path: Option<String>) -> TexpressoStatus {
    let mut status = TexpressoStatus {
        available: false,
        path: None,
        version: None,
        svg: false,
        parent_watch: false,
        reason: None,
    };
    if !cfg!(target_os = "macos") {
        status.reason = Some("TeXpresso preview is supported only on macOS".into());
        return status;
    }
    let env_path = super::build_tex_env_path();
    let Some(path) = candidate(configured_path, &env_path).await else {
        status.reason =
            Some("No executable TeXpresso found at the configured path or on PATH".into());
        return status;
    };
    status.path = Some(path.to_string_lossy().into_owned());
    let capabilities = match probe(&path, "-capabilities", &env_path).await {
        Ok(output) => serde_json::from_slice::<serde_json::Value>(&output).ok(),
        Err(error) => {
            status.reason = Some(error);
            return status;
        }
    };
    let headless = capabilities.as_ref().is_some_and(|value| {
        value["previewProtocol"].as_u64() == Some(1) && supports_codec(value, "png")
    });
    if !headless {
        status.reason =
            Some("TeXpresso does not advertise the required headless PNG protocol".into());
        return status;
    }
    // The downstream v2.0.3 binaries advertise protocol support without
    // publishing the extension package version.
    status.available = true;
    status.svg = capabilities
        .as_ref()
        .is_some_and(|value| supports_codec(value, "svg"));
    status.parent_watch = capabilities
        .as_ref()
        .is_some_and(|value| value["parentWatch"].as_bool() == Some(true));
    status
}

fn supports_codec(value: &serde_json::Value, codec: &str) -> bool {
    value["codecs"].as_array().is_some_and(|codecs| {
        codecs
            .iter()
            .any(|supported| supported.as_str() == Some(codec))
    })
}

#[cfg(target_os = "macos")]
mod supervisor;
#[cfg(target_os = "macos")]
pub use supervisor::*;

#[cfg(not(target_os = "macos"))]
#[derive(Default)]
pub struct Supervisor;

#[cfg(not(target_os = "macos"))]
impl Supervisor {
    pub async fn shutdown(&self) {}
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn latex_texpresso_update() -> Result<(), String> {
    Err("TeXpresso preview is supported only on macOS".into())
}
