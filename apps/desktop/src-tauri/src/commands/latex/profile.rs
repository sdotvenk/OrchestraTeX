use super::LaTeXCompilationState;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::MessageDialogButtons;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct BuildProfile {
    pub compiler: String,
    pub latexmk_engine: String,
    pub shell_escape: bool,
    pub custom_args: Vec<String>,
    pub custom_compiler_path: Option<String>,
}

impl Default for BuildProfile {
    fn default() -> Self {
        Self {
            compiler: "auto".into(),
            latexmk_engine: "pdflatex".into(),
            shell_escape: false,
            custom_args: Vec::new(),
            custom_compiler_path: None,
        }
    }
}

impl BuildProfile {
    fn privileged(&self) -> bool {
        self.shell_escape || !self.custom_args.is_empty() || self.custom_compiler_path.is_some()
    }

    fn validate(&self) -> Result<(), String> {
        if self.compiler != "auto" && !super::AUTO_COMPILERS.contains(&self.compiler.as_str()) {
            return Err("Unknown LaTeX compiler".into());
        }
        if !matches!(
            self.latexmk_engine.as_str(),
            "pdflatex" | "xelatex" | "lualatex"
        ) {
            return Err("Unknown latexmk engine".into());
        }
        for arg in &self.custom_args {
            let flag = arg.split('=').next().unwrap_or_default();
            if matches!(
                flag.trim_start_matches('-'),
                "outdir"
                    | "o"
                    | "output-directory"
                    | "auxdir"
                    | "aux-directory"
                    | "jobname"
                    | "job-name"
                    | "synctex"
                    | "reruns"
                    | "r"
                    | "pass"
                    | "outfmt"
                    | "pvc"
                    | "pv"
            ) {
                return Err(format!("{flag} is managed by OrchestraTeX"));
            }
        }
        Ok(())
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| e.to_string())?
        .join("latex-build.json"))
}

async fn read_saved(app: &AppHandle) -> Result<Option<BuildProfile>, String> {
    match tokio::fs::read(settings_path(app)?).await {
        Ok(bytes) => {
            let profile: BuildProfile =
                serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            profile.validate()?;
            Ok(Some(profile))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) async fn load(app: &AppHandle) -> Result<BuildProfile, String> {
    Ok(read_saved(app).await?.unwrap_or_default())
}

#[tauri::command]
pub async fn latex_get_build_profile(app: AppHandle) -> Result<Option<BuildProfile>, String> {
    read_saved(&app).await
}

#[tauri::command]
pub async fn latex_save_build_profile(
    app: AppHandle,
    state: State<'_, LaTeXCompilationState>,
    profile: BuildProfile,
) -> Result<BuildProfile, String> {
    profile.validate()?;
    let _guard = state.profile_writes.lock().await;
    let previous = read_saved(&app).await.unwrap_or_default();
    if previous.as_ref() == Some(&profile) {
        return Ok(profile);
    }
    if profile.privileged() {
        let details = [
            format!("Compiler: {}", profile.compiler),
            format!("latexmk engine: {}", profile.latexmk_engine),
            format!(
                "Executable: {}",
                profile.custom_compiler_path.as_deref().unwrap_or("default")
            ),
            format!(
                "Arguments: {}",
                serde_json::to_string(&profile.custom_args).map_err(|e| e.to_string())?
            ),
            format!("Shell escape: {}", profile.shell_escape),
        ];
        let details: Vec<_> = details.iter().map(String::as_str).collect();
        let dialog = super::super::util::approval_dialog(
            &app,
            "Save these compiler settings? They can run programs on this computer when building a project.",
            &details,
        )?
        .title("Save LaTeX compiler settings")
        .buttons(MessageDialogButtons::YesNo);
        let approved = tokio::task::spawn_blocking(move || dialog.blocking_show())
            .await
            .map_err(|e| e.to_string())?;
        if !approved {
            return Ok(previous.unwrap_or_default());
        }
    }
    let path = settings_path(&app)?;
    let parent = path.parent().ok_or("Missing LaTeX settings directory")?;
    tokio::fs::create_dir_all(parent)
        .await
        .map_err(|e| e.to_string())?;
    let pending = parent.join(format!("latex-build-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(&profile).map_err(|e| e.to_string())?;
    let saved = async {
        tokio::fs::write(&pending, bytes).await?;
        tokio::fs::rename(&pending, path).await
    }
    .await;
    if let Err(error) = saved {
        let _ = tokio::fs::remove_file(pending).await;
        return Err(error.to_string());
    }
    Ok(profile)
}
