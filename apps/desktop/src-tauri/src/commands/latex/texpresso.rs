//! Discovery and supervision for the independently installed TeXpresso runtime.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{AppHandle, Manager};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TexpressoStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub svg: bool,
    pub synctex_precision: bool,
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

async fn candidate(env_path: &str) -> Option<PathBuf> {
    for directory in std::env::split_paths(env_path).filter(|p| p.is_absolute()) {
        let path = directory.join("texpresso");
        if super::is_executable(&path).await {
            return Some(path);
        }
    }
    None
}

#[tauri::command]
pub async fn latex_detect_texpresso(app: AppHandle) -> TexpressoStatus {
    let mut status = TexpressoStatus {
        available: false,
        path: None,
        version: None,
        svg: false,
        synctex_precision: false,
        parent_watch: false,
        reason: None,
    };
    if !cfg!(target_os = "macos") {
        status.reason = Some("TeXpresso preview is supported only on macOS".into());
        return status;
    }
    let env_path = super::build_tex_env_path();
    let path = match approved_executable(&app).await {
        Ok(path) => path,
        Err(error) => {
            status.reason = Some(error);
            return status;
        }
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
    status.synctex_precision = capabilities
        .as_ref()
        .is_some_and(|value| value["synctexPrecision"].as_u64() == Some(1));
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

static OPT_IN_WRITES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn opt_in_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("texpresso-opt-in.json"))
}

fn workspace_contains(app: &AppHandle, path: &Path) -> bool {
    let state = app.state::<std::sync::Mutex<super::super::fs::ProjectState>>();
    super::super::fs::open_project_path(&state).is_ok_and(|root| path.starts_with(root))
}

async fn read_approved_executable(settings: &Path) -> Result<PathBuf, String> {
    let bytes = tokio::fs::read(settings).await.map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            "Enable TeXpresso in OrchestraTeX settings and approve the native prompt".to_string()
        } else {
            error.to_string()
        }
    })?;
    let path: PathBuf = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    if !path.is_absolute()
        || dunce::canonicalize(&path).ok().as_deref() != Some(&path)
        || !super::is_executable(&path).await
    {
        return Err(
            "The approved TeXpresso executable changed. Enable it again in settings.".into(),
        );
    }
    Ok(path)
}

async fn approved_executable(app: &AppHandle) -> Result<PathBuf, String> {
    let settings = opt_in_path(app)?;
    if workspace_contains(app, &settings) {
        return Err("TeXpresso settings must be outside the open project".into());
    }
    let path = read_approved_executable(&settings).await?;
    if workspace_contains(app, &path) {
        return Err("Install TeXpresso outside the open project before enabling it".into());
    }
    Ok(path)
}

#[tauri::command]
pub async fn latex_set_texpresso_opt_in(app: AppHandle, enabled: bool) -> Result<bool, String> {
    if !cfg!(target_os = "macos") {
        return Err("TeXpresso preview is supported only on macOS".into());
    }
    let _guard = OPT_IN_WRITES.lock().await;
    let settings = opt_in_path(&app)?;
    if workspace_contains(&app, &settings) {
        return Err("TeXpresso settings must be outside the open project".into());
    }
    if !enabled {
        match tokio::fs::remove_file(settings).await {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
        }
        app.state::<Supervisor>().shutdown().await;
        return Ok(false);
    }
    let path = candidate(&super::build_tex_env_path())
        .await
        .ok_or("No executable TeXpresso found on PATH")?;
    let path = dunce::canonicalize(path).map_err(|e| e.to_string())?;
    if workspace_contains(&app, &path) {
        return Err("Install TeXpresso outside the open project before enabling it".into());
    }
    if read_approved_executable(&settings).await.as_ref().ok() == Some(&path) {
        return Ok(true);
    }
    let dialog = super::super::util::approval_dialog(
        &app,
        "Allow OrchestraTeX to run this TeXpresso preview helper?",
        &[&format!("{path:?}")],
    )?
    .title("Enable TeXpresso preview")
    .buttons(tauri_plugin_dialog::MessageDialogButtons::YesNo);
    if !tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .map_err(|e| e.to_string())?
    {
        return Ok(false);
    }
    let parent = settings
        .parent()
        .ok_or("Missing TeXpresso settings directory")?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|e| e.to_string())?;
    let pending = parent.join(format!("texpresso-approval-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(&path).map_err(|e| e.to_string())?;
    let saved = async {
        tokio::fs::write(&pending, bytes).await?;
        tokio::fs::rename(&pending, settings).await
    }
    .await;
    if let Err(error) = saved {
        let _ = tokio::fs::remove_file(pending).await;
        return Err(error.to_string());
    }
    Ok(true)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn latex_texpresso_update() -> Result<(), String> {
    Err("TeXpresso preview is supported only on macOS".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::read_approved_executable;
    use std::{fs, os::unix::fs::PermissionsExt};

    #[tokio::test]
    async fn texpresso_requires_a_persisted_canonical_executable() {
        let temporary = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temporary.path()).unwrap();
        let settings = root.join("texpresso-opt-in.json");
        let binary = root.join("texpresso");
        fs::write(&binary, b"#!/bin/sh\n").unwrap();
        fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(read_approved_executable(&settings).await.is_err());
        fs::write(&settings, serde_json::to_vec(&binary).unwrap()).unwrap();
        assert_eq!(read_approved_executable(&settings).await.unwrap(), binary);
        fs::remove_file(&binary).unwrap();
        std::os::unix::fs::symlink("/bin/sh", &binary).unwrap();
        assert!(read_approved_executable(&settings).await.is_err());
    }
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn latex_texpresso_synctex() -> Result<(), String> {
    Err("TeXpresso preview is supported only on macOS".into())
}
