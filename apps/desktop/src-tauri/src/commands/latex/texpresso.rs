//! Discovery for the optional, independently installed TeXpresso runtime.
//!
//! TODO(H3c): connect a supervised session, generation-aware image transport,
//! dirty-buffer replay and H1 fallback before exposing an opt-in switch.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexpressoStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub reason: Option<String>,
}

fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    for word in text.split_whitespace() {
        let word = word.trim_start_matches('v');
        let mut parts = word.split('.');
        let (Some(major), Some(minor), Some(patch), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if let (Ok(major), Ok(minor), Ok(patch)) = (major.parse(), minor.parse(), patch.parse()) {
            return Some((major, minor, patch));
        }
    }
    None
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
        value.get("previewProtocol").and_then(|v| v.as_u64()) == Some(1)
            && value
                .get("codecs")
                .and_then(|v| v.as_array())
                .is_some_and(|codecs| codecs.iter().any(|codec| codec.as_str() == Some("png")))
    });
    if !headless {
        status.reason =
            Some("TeXpresso does not advertise the required headless PNG protocol".into());
        return status;
    }
    let version = match probe(&path, "--version", &env_path).await {
        Ok(output) => String::from_utf8(output)
            .ok()
            .and_then(|text| parse_version(&text)),
        Err(_) => None,
    };
    if let Some((major, minor, patch)) = version {
        status.version = Some(format!("{major}.{minor}.{patch}"));
    }
    match version {
        Some(v) if v >= (2, 0, 3) => status.available = true,
        Some(_) => status.reason = Some("TeXpresso 2.0.3 or newer is required".into()),
        None => status.reason = Some("Could not verify the TeXpresso release version".into()),
    }
    status
}

#[cfg(test)]
mod tests {
    use super::parse_version;

    #[test]
    fn parses_release_versions_without_accepting_partial_or_prerelease_versions() {
        assert_eq!(parse_version("texpresso v2.0.3"), Some((2, 0, 3)));
        assert_eq!(parse_version("texpresso 12.10.9"), Some((12, 10, 9)));
        assert_eq!(parse_version("texpresso 2.0"), None);
        assert_eq!(parse_version("texpresso 2.0.3-rc1"), None);
        assert_eq!(parse_version(""), None);
    }
}
