pub mod acp;
pub mod binary;
pub mod claude;
pub mod codex;
pub mod delegation;
pub mod orchestration;
mod orchestration_mcp;
pub mod store;
pub mod types;
pub mod usage_log;
pub(crate) mod word;
pub mod worktree;

use acp::{probe_acp, AcpClient};
use binary::find_cli_binary;
use claude::{probe_claude, run_claude_one_shot, spawn_claude_session, ClaudeSessionHandle};
use codex::{ensure_codex_client, probe_codex, run_codex_one_shot, CodexClient};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use store::ThreadStore;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::MessageDialogButtons;
use tokio::sync::{oneshot, Mutex, RwLock};
use types::{
    now_millis, AgentMessage, AgentPart, AgentProviderId, AgentStreamEvent, AgentThread,
    AttachmentInput, InteractionMode, InteractionResponse, ProviderCustomConfig, ProviderStatus,
    RateLimitsSnapshot, RuntimeMode, ScheduleRunResult, ThreadLineageKind, ThreadSchedule,
    ThreadSummary, ENABLED_PROVIDERS,
};

pub struct AgentManagerState {
    store: Mutex<Option<Arc<ThreadStore>>>,
    usage_log: Mutex<Option<Arc<usage_log::UsageLogStore>>>,
    claude_sessions: Arc<Mutex<HashMap<String, ClaudeSessionHandle>>>,
    codex_client: Arc<Mutex<Option<CodexClient>>>,
    codex_threads: Mutex<HashMap<String, CodexClient>>,
    pub(crate) lifecycle: RwLock<()>,
    lifecycle_generation: std::sync::atomic::AtomicU64,
    acp_clients: Arc<Mutex<HashMap<String, AcpClient>>>,
    rate_limit_cache: Arc<Mutex<HashMap<AgentProviderId, RateLimitsSnapshot>>>,
    worktree_locks: worktree::WorktreeLockMap,
    turn_start_locks: worktree::WorktreeLockMap,
    orchestration: orchestration::OrchestrationState,
    review_turns: Mutex<HashMap<String, ReviewTurn>>,
    provider_probe: Mutex<Option<(String, oneshot::Sender<()>)>>,
    custom_command_approval: Mutex<()>,
}

/// The local user message identifies a review turn across provider protocols.
#[derive(Clone)]
pub(super) struct ReviewTurn {
    project_path: String,
    thread_id: String,
    message_id: String,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewReceipt {
    project_path: String,
    thread_id: String,
    message_id: String,
    succeeded: bool,
    final_text: Option<String>,
}

fn review_result_line(text: &str) -> Option<String> {
    const PREFIX: &str = "ORCHESTRATEX_COMMENT_RESULTS:";
    let text = text.trim_end();
    let mut markers = text.lines().filter(|line| line.starts_with(PREFIX));
    let line = markers.next()?;
    if line.len() > 256 * 1024 || !text.ends_with(line) || markers.next().is_some() {
        return None;
    }
    Some(line.to_owned())
}

fn review_receipt_path(app: &AppHandle, message_id: &str) -> Result<std::path::PathBuf, String> {
    let id = uuid::Uuid::parse_str(message_id).map_err(|_| "Invalid review message ID")?;
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("review-receipts")
        .join(format!("{id}.json")))
}

#[tauri::command]
pub async fn agent_review_receipt(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    message_id: String,
) -> Result<Option<ReviewReceipt>, String> {
    super::fs::require_open_project(&app.state(), &project_path)?;
    let path = review_receipt_path(&app, &message_id)?;
    // Finish holds this lock through persistence so recovery cannot read a
    // completed turn as abandoned while its receipt is being written.
    let turns = state.review_turns.lock().await;
    if turns
        .get(&message_id)
        .is_some_and(|turn| turn.project_path == project_path && turn.thread_id == thread_id)
    {
        return Ok(None);
    }
    load_review_receipt(&path, project_path, thread_id, message_id)
        .await
        .map(Some)
}

async fn load_review_receipt(
    path: &std::path::Path,
    project_path: String,
    thread_id: String,
    message_id: String,
) -> Result<ReviewReceipt, String> {
    match tokio::fs::read(path).await {
        Ok(bytes) => {
            let receipt: ReviewReceipt =
                serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            if receipt.project_path != project_path
                || receipt.thread_id != thread_id
                || receipt.message_id != message_id
            {
                return Err("Review receipt belongs to another turn".into());
            }
            Ok(receipt)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(ReviewReceipt {
            project_path,
            thread_id,
            message_id,
            succeeded: false,
            final_text: None,
        }),
        Err(error) => Err(error.to_string()),
    }
}

impl ReviewTurn {
    async fn finish(self, app: &AppHandle, succeeded: bool, final_text: Option<&str>) {
        let Some(manager) = app.try_state::<AgentManagerState>() else {
            return;
        };
        let mut turns = manager.review_turns.lock().await;
        if !turns.get(&self.message_id).is_some_and(|turn| {
            turn.project_path == self.project_path && turn.thread_id == self.thread_id
        }) {
            return;
        }
        let receipt = ReviewReceipt {
            project_path: self.project_path,
            thread_id: self.thread_id,
            message_id: self.message_id,
            succeeded,
            final_text: final_text.and_then(review_result_line),
        };
        if let Ok(path) = review_receipt_path(app, &receipt.message_id) {
            if let (Some(parent), Ok(bytes)) = (path.parent(), serde_json::to_vec(&receipt)) {
                let pending = path.with_extension("pending");
                if tokio::fs::create_dir_all(parent).await.is_ok()
                    && tokio::fs::write(&pending, bytes).await.is_ok()
                {
                    let _ = tokio::fs::rename(&pending, &path).await;
                }
                let _ = tokio::fs::remove_file(pending).await;
            }
        }
        turns.remove(&receipt.message_id);
        drop(turns);
        let _ = app.emit_to("main", "agent-review-turn-completed", &receipt);
    }

    async fn finish_from_thread(
        self,
        app: &AppHandle,
        succeeded: bool,
        thread: Option<&AgentThread>,
        assistant_id: Option<&str>,
    ) {
        let final_text = thread
            .and_then(|thread| {
                thread
                    .messages
                    .iter()
                    .find(|m| Some(m.id.as_str()) == assistant_id)
            })
            .and_then(|message| {
                message.parts.iter().rev().find_map(|part| match part {
                    AgentPart::Text { text, .. } if !text.trim().is_empty() => Some(text.as_str()),
                    _ => None,
                })
            });
        self.finish(app, succeeded, final_text).await;
    }
}

impl Default for AgentManagerState {
    fn default() -> Self {
        Self {
            store: Mutex::new(None),
            usage_log: Mutex::new(None),
            claude_sessions: Arc::new(Mutex::new(HashMap::new())),
            codex_client: Arc::new(Mutex::new(None)),
            codex_threads: Mutex::new(HashMap::new()),
            lifecycle: RwLock::new(()),
            lifecycle_generation: Default::default(),
            acp_clients: Arc::new(Mutex::new(HashMap::new())),
            rate_limit_cache: Arc::new(Mutex::new(HashMap::new())),
            worktree_locks: Arc::new(Mutex::new(HashMap::new())),
            turn_start_locks: Arc::new(Mutex::new(HashMap::new())),
            orchestration: orchestration::OrchestrationState::default(),
            review_turns: Mutex::new(HashMap::new()),
            provider_probe: Mutex::new(None),
            custom_command_approval: Mutex::new(()),
        }
    }
}

impl AgentManagerState {
    pub(crate) async fn get_store(&self, app: &AppHandle) -> Result<Arc<ThreadStore>, String> {
        let mut guard = self.store.lock().await;
        if let Some(ref existing) = *guard {
            return Ok(existing.clone());
        }
        let dir = app
            .path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("agent_threads");
        let created = Arc::new(ThreadStore::with_app(dir, app.clone()));
        *guard = Some(created.clone());
        Ok(created)
    }

    async fn active_review_turn(&self, project: &str, thread: &str) -> Option<ReviewTurn> {
        self.review_turns
            .lock()
            .await
            .values()
            .find(|turn| turn.project_path == project && turn.thread_id == thread)
            .cloned()
    }

    /// Claude limits from this session, or the last saved reading after a restart.
    async fn claude_rate_limits(&self, app: &AppHandle) -> Option<RateLimitsSnapshot> {
        if let Some(snapshot) = self
            .rate_limit_cache
            .lock()
            .await
            .get(&AgentProviderId::Claude)
            .cloned()
        {
            return Some(snapshot);
        }
        let saved = claude::load_claude_rate_limits(app).await?;
        self.rate_limit_cache
            .lock()
            .await
            .entry(AgentProviderId::Claude)
            .or_insert_with(|| saved.clone());
        Some(saved)
    }

    pub async fn get_usage_log(
        &self,
        app: &AppHandle,
    ) -> Result<Arc<usage_log::UsageLogStore>, String> {
        let mut guard = self.usage_log.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        let path = app
            .path()
            .app_data_dir()
            .map_err(|err| err.to_string())?
            .join("usage_log.jsonl");
        let created = Arc::new(usage_log::UsageLogStore::new(path));
        *guard = Some(created.clone());
        Ok(created)
    }

    /// The caller holds the exclusive lifecycle lock.
    pub async fn shutdown_all(&self, app: &AppHandle) {
        self.lifecycle_generation
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.orchestration.mcp.revoke_all().await;
        self.orchestration.clear_queues().await;
        let claude = std::mem::take(&mut *self.claude_sessions.lock().await);
        let acp = std::mem::take(&mut *self.acp_clients.lock().await);
        let codex = std::mem::take(&mut *self.codex_threads.lock().await);
        for client in claude.into_values() {
            client.kill().await;
        }
        for client in acp.into_values() {
            client.kill().await;
        }
        for client in codex.into_values() {
            client.kill().await;
        }
        if let Some(client) = self.codex_client.lock().await.take() {
            client.kill().await;
        }

        if let Ok(project) = super::fs::open_project_path(&app.state()) {
            if let Ok(store) = self.get_store(app).await {
                if let Ok(threads) = store.list_threads(&project).await {
                    for thread in threads {
                        if let Some(turn) = self.active_review_turn(&project, &thread.id).await {
                            turn.finish(app, false, None).await;
                        }
                        let _ = settle_stopped(app, &store, &thread).await;
                    }
                }
            }
        }
    }

    async fn ensure_thread_codex(
        &self,
        app: &AppHandle,
        store: &Arc<ThreadStore>,
        thread: &ThreadSummary,
        binary: &str,
    ) -> Result<CodexClient, String> {
        let previous = self.codex_threads.lock().await.remove(&thread.id);
        if let Some(previous) = previous {
            previous.kill().await;
        }
        let registration = self.orchestration.mcp.register(app, thread).await?;
        let client = CodexClient::spawn(
            app.clone(),
            store.clone(),
            self.rate_limit_cache.clone(),
            binary,
            registration,
        )
        .await?;
        self.codex_threads
            .lock()
            .await
            .insert(thread.id.clone(), client.clone());
        Ok(client)
    }
}

fn find_custom_config(
    configs: &[ProviderCustomConfig],
    provider_id: AgentProviderId,
) -> Option<&ProviderCustomConfig> {
    configs.iter().find(|c| c.provider_id == Some(provider_id))
}

#[tauri::command]
pub async fn agent_cancel_provider_probe(
    state: State<'_, AgentManagerState>,
    request_id: String,
) -> Result<(), String> {
    let mut active = state.provider_probe.lock().await;
    if active.as_ref().is_some_and(|(id, _)| id == &request_id) {
        active.take();
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_list_providers(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    request_id: String,
) -> Result<Vec<ProviderStatus>, String> {
    let (cancel, cancelled) = oneshot::channel();
    *state.provider_probe.lock().await = Some((request_id.clone(), cancel));
    let result = tokio::select! {
        biased;
        _ = cancelled => return Err("Agent discovery cancelled".into()),
        result = list_providers(&app, &state) => result,
    };
    agent_cancel_provider_probe(state, request_id).await?;
    result
}

fn provider_settings_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    if super::fs::open_project_path(&app.state()).is_ok_and(|root| dir.starts_with(root)) {
        return Err("Agent settings must be stored outside the open project".into());
    }
    Ok(dir.join("agent-provider-settings.json"))
}

async fn load_provider_settings(app: &AppHandle) -> Result<Vec<ProviderCustomConfig>, String> {
    match tokio::fs::read(provider_settings_path(app)?).await {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

#[tauri::command]
pub async fn agent_save_provider_settings(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    mut configs: Vec<ProviderCustomConfig>,
) -> Result<(), String> {
    let mut seen = HashSet::new();
    for config in &mut configs {
        let provider = config.provider_id.ok_or("Missing agent provider")?;
        provider.require_enabled()?;
        if !seen.insert(provider) {
            return Err("Duplicate agent provider".into());
        }
        if provider == AgentProviderId::CustomAcp {
            if let Some(program) = config.custom_command.as_mut() {
                approve_probe_command(
                    &app,
                    &state,
                    program,
                    config.custom_args.as_deref().unwrap_or_default(),
                )
                .await?;
            }
        } else if let Some(program) = config.binary_path.as_mut() {
            *program = approve_probe_command(&app, &state, program, &[]).await?;
        }
    }
    configs.extend(
        load_provider_settings(&app)
            .await?
            .into_iter()
            .filter(|config| {
                config
                    .provider_id
                    .is_some_and(|provider| !provider.enabled())
            }),
    );
    let path = provider_settings_path(&app)?;
    let dir = path.parent().ok_or("Missing agent settings directory")?;
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| e.to_string())?;
    let pending = dir.join(format!("agent-settings-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec(&configs).map_err(|e| e.to_string())?;
    let result = async {
        tokio::fs::write(&pending, bytes).await?;
        tokio::fs::rename(&pending, path).await
    }
    .await;
    if let Err(error) = result {
        let _ = tokio::fs::remove_file(pending).await;
        return Err(error.to_string());
    }
    Ok(())
}

#[derive(Clone, Debug, Eq, Hash, PartialEq, serde::Deserialize, serde::Serialize)]
struct CommandIdentity {
    executable: String,
    executable_hash: String,
    args: Vec<String>,
    cwd: Option<std::path::PathBuf>,
    inputs: Vec<(std::path::PathBuf, String)>,
}

async fn hash_command_file(path: &std::path::Path) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = super::util::command("/usr/bin/shasum");
        command.args(["-a", "256"]);
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = super::util::command("/usr/bin/sha256sum");
    #[cfg(windows)]
    let mut command = {
        let mut command = super::util::command("certutil.exe");
        command.arg("-hashfile");
        command
    };
    command.arg(path);
    #[cfg(windows)]
    command.arg("SHA256");
    let output = command
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err("Could not hash the custom agent executable or script.".into());
    }
    String::from_utf8_lossy(&output.stdout)
        .split_ascii_whitespace()
        .find(|word| word.len() == 64 && word.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .map(str::to_owned)
        .ok_or_else(|| "Could not verify the custom agent content hash.".into())
}

async fn resolve_command_identity(
    program: &str,
    args: &[String],
    cwd: Option<&std::path::Path>,
    prohibit_antigravity: bool,
) -> Result<CommandIdentity, String> {
    if prohibit_antigravity
        && (acp::is_antigravity_path(program)
            || args.iter().any(|arg| {
                acp::is_antigravity_path(
                    arg.split_once('=').map_or(arg.as_str(), |(_, value)| value),
                )
            }))
    {
        return Err(orchestration::ANTIGRAVITY_UNAVAILABLE.into());
    }
    let path = std::path::Path::new(program);
    let binary = if path.is_relative() && path.components().count() > 1 {
        cwd.ok_or("Open a project to resolve the relative custom agent executable.")?
            .join(path)
    } else {
        find_cli_binary(&[], Some(program))
            .await
            .map(std::path::PathBuf::from)
            .ok_or("Custom agent executable not found")?
    };
    let binary = dunce::canonicalize(binary).map_err(|_| "Custom agent executable not found")?;
    let executable = binary
        .to_str()
        .ok_or("The agent executable path must be valid Unicode")?;
    let executable_hash = hash_command_file(&binary).await?;
    let mut inputs = Vec::new();
    for arg in args {
        let value = arg.split_once('=').map_or(arg.as_str(), |(_, value)| value);
        let path = std::path::Path::new(value);
        let candidate = if path.is_absolute() {
            Some(path.to_owned())
        } else {
            cwd.map(|cwd| cwd.join(path))
        };
        if let Some(path) = candidate
            .and_then(|path| dunce::canonicalize(path).ok())
            .filter(|path| path.is_file())
        {
            inputs.push((path.clone(), hash_command_file(&path).await?));
        }
    }
    if prohibit_antigravity
        && (acp::is_antigravity_path(executable)
            || inputs
                .iter()
                .any(|(path, _)| acp::is_antigravity_path(&path.to_string_lossy())))
    {
        return Err(orchestration::ANTIGRAVITY_UNAVAILABLE.into());
    }
    Ok(CommandIdentity {
        executable: executable.to_owned(),
        executable_hash,
        args: args.to_vec(),
        cwd: cwd.map(std::path::Path::to_owned),
        inputs,
    })
}

fn prohibit_antigravity_command(lineage: Option<ThreadLineageKind>) -> bool {
    !AgentProviderId::Antigravity.enabled() || lineage == Some(ThreadLineageKind::Delegate)
}

async fn approve_probe_command(
    app: &AppHandle,
    state: &AgentManagerState,
    program: &str,
    args: &[String],
) -> Result<String, String> {
    let project = super::fs::open_project_path(&app.state()).ok();
    approve_custom_command(
        app,
        state,
        program,
        args,
        project.as_deref().map(std::path::Path::new),
        prohibit_antigravity_command(None),
    )
    .await
}

async fn approve_custom_command(
    app: &AppHandle,
    state: &AgentManagerState,
    program: &str,
    args: &[String],
    cwd: Option<&std::path::Path>,
    prohibit_antigravity: bool,
) -> Result<String, String> {
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let _guard = state.custom_command_approval.lock().await;
    let identity = resolve_command_identity(program, args, cwd, prohibit_antigravity).await?;
    let binary = std::path::Path::new(&identity.executable);
    // Only argument-free external launchers are reusable. Arguments can cause
    // interpreters to load checkout-relative inputs that are not visible here.
    let persist = args.is_empty()
        && !cwd.is_some_and(|root| binary.starts_with(root) || config_dir.starts_with(root))
        && !binary.starts_with(
            app.path()
                .app_data_dir()
                .map_err(|e| e.to_string())?
                .join("agent_threads"),
        );
    let path = config_dir.join("approved-agent-commands-v2.json");
    let mut approvals: HashSet<CommandIdentity> = if persist {
        match tokio::fs::read(&path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashSet::new(),
            Err(error) => return Err(error.to_string()),
        }
    } else {
        HashSet::new()
    };
    if persist && approvals.contains(&identity) {
        return Ok(identity.executable);
    }

    let inputs: Vec<_> = identity.inputs.iter().map(|(path, _)| path).collect();
    let dialog = super::util::approval_dialog(
        app,
        "Allow OrchestraTeX to run this custom agent?",
        &[
            &format!("Executable: {:?}", identity.executable),
            &format!("Arguments: {:?}", identity.args),
            &format!("Working directory: {cwd:?}"),
            &format!("Resolved files: {inputs:?}"),
        ],
    )?
    .title("Run custom agent")
    .buttons(MessageDialogButtons::YesNo);
    let (tx, rx) = oneshot::channel();
    dialog.show(move |approved| {
        let _ = tx.send(approved);
    });
    if tokio::time::timeout(std::time::Duration::from_secs(60), rx)
        .await
        .ok()
        .and_then(Result::ok)
        != Some(true)
    {
        return Err("Custom agent execution was declined".into());
    }
    if resolve_command_identity(program, args, cwd, prohibit_antigravity).await? != identity {
        return Err("The custom agent executable or script changed during approval.".into());
    }
    if persist {
        approvals.insert(identity.clone());
        let bytes = serde_json::to_vec(&approvals).map_err(|e| e.to_string())?;
        tokio::fs::create_dir_all(&config_dir)
            .await
            .map_err(|e| e.to_string())?;
        let pending = config_dir.join(format!("agent-approval-{}.tmp", uuid::Uuid::new_v4()));
        let saved = async {
            tokio::fs::write(&pending, bytes).await?;
            tokio::fs::rename(&pending, path).await
        }
        .await;
        if let Err(error) = saved {
            let _ = tokio::fs::remove_file(pending).await;
            return Err(error.to_string());
        }
    }
    Ok(identity.executable)
}

async fn approved_custom_binary(
    app: &AppHandle,
    state: &AgentManagerState,
    path: Option<&str>,
) -> Result<Option<String>, String> {
    match path.filter(|path| !path.trim().is_empty()) {
        Some(path) => approve_probe_command(app, state, path, &[]).await.map(Some),
        None => Ok(None),
    }
}

async fn list_providers(
    app: &AppHandle,
    state: &AgentManagerState,
) -> Result<Vec<ProviderStatus>, String> {
    let store = state.get_store(app).await?;
    let mut configs = load_provider_settings(app).await?;
    let mut custom_acp_configured = false;
    for &provider in ENABLED_PROVIDERS {
        let Some(config) = configs
            .iter_mut()
            .find(|config| config.provider_id == Some(provider))
        else {
            continue;
        };
        let (program, args): (_, &[_]) = if provider == AgentProviderId::CustomAcp {
            (
                &mut config.custom_command,
                config.custom_args.as_deref().unwrap_or_default(),
            )
        } else {
            (&mut config.binary_path, &[])
        };
        if let Some(path) = program.as_deref().filter(|path| !path.trim().is_empty()) {
            custom_acp_configured |= provider == AgentProviderId::CustomAcp;
            match approve_probe_command(app, state, path, args).await {
                Ok(approved) => *program = Some(approved),
                Err(error) if error == "Custom agent executable not found" => *program = None,
                Err(error) => return Err(error),
            }
        }
    }

    let claude_custom = find_custom_config(&configs, AgentProviderId::Claude)
        .and_then(|c| c.binary_path.as_deref());
    let codex_custom =
        find_custom_config(&configs, AgentProviderId::Codex).and_then(|c| c.binary_path.as_deref());
    let agy_cfg = find_custom_config(&configs, AgentProviderId::Antigravity);
    let grok_cfg = find_custom_config(&configs, AgentProviderId::Grok);
    let opencode_cfg = find_custom_config(&configs, AgentProviderId::OpenCode);
    let custom_acp_cfg = find_custom_config(&configs, AgentProviderId::CustomAcp);

    let probe_cwd = super::fs::open_project_path(&app.state()).unwrap_or_default();
    let cached_claude = state.claude_rate_limits(app).await;

    let (claude_st, codex_st, agy_st, custom_st, grok_st, opencode_st) = tokio::join!(
        probe_claude(claude_custom, cached_claude),
        probe_codex(
            app.clone(),
            store.clone(),
            state.rate_limit_cache.clone(),
            state.codex_client.clone(),
            codex_custom,
        ),
        async {
            if AgentProviderId::Antigravity.enabled() {
                Some(probe_acp(AgentProviderId::Antigravity, agy_cfg, "").await)
            } else {
                None
            }
        },
        async {
            if AgentProviderId::CustomAcp.enabled() && custom_acp_configured {
                Some(probe_acp(AgentProviderId::CustomAcp, custom_acp_cfg, &probe_cwd).await)
            } else {
                None
            }
        },
        probe_acp(AgentProviderId::Grok, grok_cfg, &probe_cwd),
        probe_acp(AgentProviderId::OpenCode, opencode_cfg, &probe_cwd),
    );
    let list = [
        Some(claude_st),
        Some(codex_st),
        Some(grok_st),
        Some(opencode_st),
        agy_st,
        custom_st,
    ]
        .into_iter()
        .flatten()
        .filter(|status| status.id.enabled())
        .collect();

    Ok(list)
}

#[tauri::command]
pub async fn agent_refresh_rate_limits(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    provider_id: AgentProviderId,
) -> Result<Option<RateLimitsSnapshot>, String> {
    provider_id.require_enabled()?;
    match provider_id {
        AgentProviderId::Codex => {
            let store = state.get_store(&app).await?;
            let custom_binary_path = approved_custom_binary(
                &app,
                &state,
                find_custom_config(&load_provider_settings(&app).await?, provider_id)
                    .and_then(|config| config.binary_path.as_deref()),
            )
            .await?;
            let bin = find_cli_binary(&["codex"], custom_binary_path.as_deref())
                .await
                .ok_or_else(|| "Codex CLI not found.".to_string())?;
            let client = ensure_codex_client(
                app.clone(),
                store,
                state.rate_limit_cache.clone(),
                state.codex_client.clone(),
                &bin,
            )
            .await?;
            let snap = client.read_rate_limits().await?;
            let _ = app.emit_to(
                "main",
                "agent-event",
                AgentStreamEvent::RateLimitsUpdated {
                    provider_id: AgentProviderId::Codex,
                    rate_limits: snap.clone(),
                },
            );
            Ok(Some(snap))
        }
        AgentProviderId::Claude => Ok(state.claude_rate_limits(&app).await),
        _ => Ok(state
            .rate_limit_cache
            .lock()
            .await
            .get(&provider_id)
            .cloned()),
    }
}

#[tauri::command]
pub async fn agent_create_worktree(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
) -> Result<ThreadSummary, String> {
    let _lifecycle = state.lifecycle.write().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _policy = state.orchestration.policy.lock().await;
    let store = state.get_store(&app).await?;
    let threads = store.list_threads(&project_path).await?;
    if threads.iter().any(|t| {
        t.lineage_kind == Some(ThreadLineageKind::Delegate)
            && (t.id == thread_id || t.parent_thread_id.as_deref() == Some(&thread_id))
    }) {
        return Err("Delegated threads share their parent's checkout.".into());
    }
    worktree::create_worktree_core(
        Some(&app),
        &store,
        &state.worktree_locks,
        &project_path,
        &thread_id,
    )
    .await
}

#[tauri::command]
pub async fn agent_list_threads(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
) -> Result<Vec<ThreadSummary>, String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    store.list_threads(&project_path).await
}

#[tauri::command]
pub async fn agent_search_messages(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    query: String,
    include_archived: bool,
) -> Result<store::MessageSearchResults, String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    store
        .search_messages(&project_path, &query, include_archived)
        .await
}

#[tauri::command]
pub async fn agent_load_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
) -> Result<AgentThread, String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))
}

async fn confirm_full_access(app: &AppHandle, project: &str) -> Result<(), String> {
    let dialog = super::util::approval_dialog(
        app,
        "Allow this agent thread to run with full access?",
        &[
            project,
            "The agent may run commands and edit files with your account's permissions.",
        ],
    )?
    .title("Agent full access")
    .buttons(MessageDialogButtons::YesNo);
    let (tx, rx) = oneshot::channel();
    dialog.show(move |approved| {
        let _ = tx.send(approved);
    });
    if tokio::time::timeout(std::time::Duration::from_secs(60), rx)
        .await
        .ok()
        .and_then(Result::ok)
        != Some(true)
    {
        return Err("Agent full access was declined".into());
    }
    super::fs::require_open_project(&app.state(), project)?;
    Ok(())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_create_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    provider_id: AgentProviderId,
    model: Option<String>,
    reasoning_effort: Option<String>,
    interaction_mode: Option<InteractionMode>,
    runtime_mode: Option<RuntimeMode>,
    title: Option<String>,
    separate_copy: Option<bool>,
) -> Result<AgentThread, String> {
    provider_id.require_enabled()?;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    if runtime_mode == Some(RuntimeMode::FullAccess) {
        confirm_full_access(&app, &project_path).await?;
    }
    let _lifecycle = state.lifecycle.write().await;
    super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let mut thread = store
        .create_thread(
            project_path.clone(),
            provider_id,
            model,
            reasoning_effort,
            interaction_mode.unwrap_or_default(),
            runtime_mode.unwrap_or_default(),
            title,
        )
        .await?;
    if separate_copy.unwrap_or(false) {
        thread.summary = match worktree::create_worktree_core(
            None,
            &store,
            &state.worktree_locks,
            &project_path,
            &thread.summary.id,
        )
        .await
        {
            Ok(summary) => summary,
            Err(error) => {
                store
                    .delete_thread(&project_path, &thread.summary.id)
                    .await?;
                return Err(error);
            }
        };
    }
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: thread.summary.clone(),
        },
    );
    Ok(thread)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_update_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    title: Option<String>,
    pinned: Option<bool>,
    archived: Option<bool>,
    provider_id: Option<AgentProviderId>,
    model: Option<String>,
    reasoning_effort: Option<String>,
    interaction_mode: Option<InteractionMode>,
    runtime_mode: Option<RuntimeMode>,
    allow_agent_delegation: Option<bool>,
) -> Result<ThreadSummary, String> {
    if let Some(provider) = provider_id {
        provider.require_enabled()?;
    }
    let _lifecycle = state.lifecycle.write().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _policy = state.orchestration.policy.lock().await;
    let _thread_guard =
        worktree::acquire_thread_lock(&state.worktree_locks, &project_path, &thread_id).await;
    let store = state.get_store(&app).await?;
    let existing = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    if archived == Some(false)
        && store
            .workspace_root(&project_path, &existing.summary)
            .is_err()
    {
        return Err("This thread’s separate copy is unavailable.".into());
    }
    if provider_id.is_some() || runtime_mode.is_some() || interaction_mode.is_some() {
        let mut next = existing.summary.clone();
        next.provider_id = provider_id.unwrap_or(next.provider_id);
        next.runtime_mode = runtime_mode.unwrap_or(next.runtime_mode);
        next.interaction_mode = interaction_mode.unwrap_or(next.interaction_mode);
        orchestration::validate_update(&store, &next).await?;
    }

    let provider_changed = provider_id
        .map(|p| p != existing.summary.provider_id)
        .unwrap_or(false);

    let next_effort =
        reasoning_effort
            .as_ref()
            .map(|e| if e.is_empty() { None } else { Some(e.clone()) });
    let effort_changed = next_effort
        .as_ref()
        .map(|e| *e != existing.summary.reasoning_effort)
        .unwrap_or(false);
    let full_access_changed = runtime_mode
        .map(|rm| {
            (rm == RuntimeMode::FullAccess)
                != (existing.summary.runtime_mode == RuntimeMode::FullAccess)
        })
        .unwrap_or(false);
    let is_turn_active = orchestration::is_active(&existing.summary.status);
    let claude_startup_change = !provider_changed
        && existing.summary.provider_id == AgentProviderId::Claude
        && (effort_changed || full_access_changed);
    let acp_runtime_changed = !provider_changed
        && matches!(
            existing.summary.provider_id,
            AgentProviderId::Antigravity
                | AgentProviderId::CustomAcp
                | AgentProviderId::Grok
                | AgentProviderId::OpenCode
        )
        && runtime_mode
            .map(|rm| rm != existing.summary.runtime_mode)
            .unwrap_or(false);

    if is_turn_active
        && (provider_changed
            || claude_startup_change
            || acp_runtime_changed
            || interaction_mode.is_some_and(|mode| mode != existing.summary.interaction_mode)
            || runtime_mode.is_some_and(|mode| mode != existing.summary.runtime_mode))
    {
        return Err(
            "Stop the active turn before changing provider, effort, or access mode on a running thread."
                .to_string(),
        );
    }

    if runtime_mode.unwrap_or(existing.summary.runtime_mode) == RuntimeMode::FullAccess
        && (full_access_changed || provider_changed)
    {
        confirm_full_access(&app, &project_path).await?;
    }

    if archived == Some(true) {
        stop_subtree(&app, &state, &store, &project_path, &thread_id, false).await?;
    }
    if allow_agent_delegation == Some(false) {
        state
            .orchestration
            .mcp
            .revoke(&project_path, &thread_id)
            .await;
        for child in orchestration::subtree(&store.list_threads(&project_path).await?, &thread_id) {
            orchestration::cancel_queue(&app, &state, &store, &project_path, &child.id).await;
        }
    }

    let existing_claude_handle =
        if !provider_changed && existing.summary.provider_id == AgentProviderId::Claude {
            let guard = state.claude_sessions.lock().await;
            guard.get(&thread_id).cloned()
        } else {
            None
        };

    if let Some(handle) = existing_claude_handle {
        if claude_startup_change {
            // Idle Claude process cannot apply --effort or --allow-dangerously-skip-permissions live.
            // Terminate it while preserving provider_session_id so the next turn resumes with the new flags.
            let removed = { state.claude_sessions.lock().await.remove(&thread_id) };
            if let Some(removed) = removed {
                removed.kill().await;
            }
        } else {
            let mut live_failed: Option<String> = None;
            if let Some(ref m) = model {
                if !m.is_empty() && existing.summary.model.as_deref() != Some(m.as_str()) {
                    if let Err(err) = handle.set_model(m).await {
                        live_failed = Some(err);
                    }
                }
            }
            let next_interaction = interaction_mode.unwrap_or(existing.summary.interaction_mode);
            let next_runtime = runtime_mode.unwrap_or(existing.summary.runtime_mode);
            if live_failed.is_none()
                && (next_interaction != existing.summary.interaction_mode
                    || next_runtime != existing.summary.runtime_mode)
            {
                if let Err(err) = handle
                    .set_permission_mode(next_interaction, next_runtime)
                    .await
                {
                    live_failed = Some(err);
                }
            }
            if let Some(err) = live_failed {
                if is_turn_active {
                    return Err(format!("Failed to apply Claude setting live: {}", err));
                }
                // Idle session rejected/timed out on live RPC; restart on next turn while keeping provider_session_id.
                let removed = { state.claude_sessions.lock().await.remove(&thread_id) };
                if let Some(removed) = removed {
                    removed.kill().await;
                }
            }
        }
    }

    let updated = store
        .mutate_thread(&project_path, &thread_id, |t| {
            if let Some(ref v) = title {
                t.summary.title = v.clone();
            }
            if let Some(v) = pinned {
                t.summary.pinned = v;
            }
            if let Some(v) = archived {
                t.summary.archived = v;
            }
            if let Some(p) = provider_id {
                if p != t.summary.provider_id {
                    t.summary.provider_id = p;
                    t.summary.provider_session_id = None;
                    t.summary.agent_delegation_supported = None;
                    t.summary.allow_agent_delegation = false;
                }
            }
            if let Some(enabled) = allow_agent_delegation {
                t.summary.allow_agent_delegation = enabled;
                t.summary.agent_delegation_supported = None;
            }
            if let Some(ref m) = model {
                t.summary.model = if m.is_empty() { None } else { Some(m.clone()) };
            }
            if let Some(ref e) = reasoning_effort {
                t.summary.reasoning_effort = if e.is_empty() { None } else { Some(e.clone()) };
            }
            if let Some(im) = interaction_mode {
                t.summary.interaction_mode = im;
            }
            if let Some(rm) = runtime_mode {
                t.summary.runtime_mode = rm;
                t.full_access_approved = rm == RuntimeMode::FullAccess;
            }
        })
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    if provider_changed || acp_runtime_changed {
        state
            .orchestration
            .mcp
            .revoke(&project_path, &thread_id)
            .await;
        kill_thread_provider(&state, &existing).await;
    }

    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: updated.summary.clone(),
        },
    );
    Ok(updated.summary)
}

#[tauri::command]
pub async fn agent_delete_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
) -> Result<(), String> {
    let _lifecycle = state.lifecycle.write().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    stop_subtree(&app, &state, &store, &project_path, &thread_id, false).await?;
    store.delete_thread(&project_path, &thread_id).await?;
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadDeleted {
            project_path,
            thread_id,
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn agent_fork_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    fork_to_main_workspace: Option<bool>,
) -> Result<AgentThread, String> {
    let _lifecycle = state.lifecycle.read().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let source = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    let custom_binary_path = if source.summary.provider_session_id.is_some()
        && matches!(
            source.summary.provider_id,
            AgentProviderId::Claude | AgentProviderId::Codex
        ) {
        approved_custom_binary(
            &app,
            &state,
            find_custom_config(
                &load_provider_settings(&app).await?,
                source.summary.provider_id,
            )
            .and_then(|config| config.binary_path.as_deref()),
        )
        .await?
    } else {
        None
    };

    let now = now_millis();
    let new_id = uuid::Uuid::new_v4().to_string();
    let mut forked = AgentThread {
        full_access_approved: source.full_access_approved,
        summary: ThreadSummary {
            id: new_id.clone(),
            project_path: source.summary.project_path.clone(),
            title: format!("{} (Fork)", source.summary.title),
            provider_id: source.summary.provider_id,
            provider_session_id: None,
            model: source.summary.model.clone(),
            reasoning_effort: source.summary.reasoning_effort.clone(),
            interaction_mode: source.summary.interaction_mode,
            runtime_mode: source.summary.runtime_mode,
            pinned: false,
            archived: false,
            created_at: now,
            updated_at: now,
            message_count: source.messages.len(),
            last_preview: source.summary.last_preview.clone(),
            status: "idle".to_string(),
            allow_agent_delegation: false,
            last_turn_cancelled: false,
            queued_agent_turns: 0,
            agent_delegation_supported: None,
            workspace_path: if fork_to_main_workspace.unwrap_or(false) {
                None
            } else {
                source.summary.workspace_path.clone()
            },
            workspace_branch: if fork_to_main_workspace.unwrap_or(false) {
                None
            } else {
                source.summary.workspace_branch.clone()
            },
            parent_thread_id: Some(thread_id),
            lineage_kind: Some(ThreadLineageKind::Fork),
            schedule: None,
        },
        messages: source.messages.clone(),
        usage: source.usage.clone(),
        tasks: source.tasks.clone(),
        pending_interaction: None,
    };

    if source.summary.provider_id == AgentProviderId::Codex {
        if let Some(ref src_sid) = source.summary.provider_session_id {
            let bin = find_cli_binary(&["codex"], custom_binary_path.as_deref())
                .await
                .ok_or_else(|| "Codex CLI not found".to_string())?;
            let client = ensure_codex_client(
                app.clone(),
                store.clone(),
                state.rate_limit_cache.clone(),
                state.codex_client.clone(),
                &bin,
            )
            .await?;
            forked.summary.provider_session_id =
                client.fork_thread(src_sid, &forked.summary).await.ok();
        }
    }

    store.save_thread(forked.clone()).await?;

    if source.summary.provider_id == AgentProviderId::Claude {
        if let Some(ref src_sid) = source.summary.provider_session_id {
            if let Ok(handle) = spawn_claude_session(
                app.clone(),
                store.clone(),
                state.rate_limit_cache.clone(),
                state.claude_sessions.clone(),
                &forked,
                custom_binary_path.as_deref(),
                Some(src_sid),
            )
            .await
            {
                state.claude_sessions.lock().await.insert(new_id, handle);
            }
        }
    }

    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: forked.summary.clone(),
        },
    );
    Ok(forked)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct TurnCheckpointMetadata<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    thread_id: &'a str,
    title: &'a str,
    provider_id: AgentProviderId,
    phase: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace_path: Option<&'a str>,
}

pub(crate) async fn capture_turn_checkpoint(
    summary: &ThreadSummary,
    user_msg_id: &str,
    phase: &str,
) {
    let dir = summary.effective_workspace_path();
    let metadata = TurnCheckpointMetadata {
        kind: "agentTurn",
        thread_id: &summary.id,
        title: &summary.title,
        provider_id: summary.provider_id,
        phase,
        workspace_path: summary.workspace_path.as_deref(),
    };
    let Ok(message) = serde_json::to_string(&metadata) else {
        return;
    };
    let _ = crate::commands::checkpoints::create_turn_checkpoint(dir, user_msg_id, phase, message)
        .await;
}

pub(crate) const MAX_ATTACHMENT_SIZE: usize = 20 * 1024 * 1024;

pub(crate) async fn thread_workspace(
    app: &AppHandle,
    project: &str,
    thread_id: &str,
) -> Result<std::path::PathBuf, String> {
    let store = app.state::<AgentManagerState>().get_store(app).await?;
    let thread = store
        .get_thread(project, thread_id)
        .await?
        .ok_or("Thread not found")?;
    store.workspace_root(project, &thread.summary)
}

fn attachment_size_limit(provider: AgentProviderId, mime: &str) -> Result<usize, String> {
    provider.require_enabled()?;
    match mime {
        "text/plain" | "text/markdown" | "application/x-tex" => Ok(256 * 1024),
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp" => {
            Ok(MAX_ATTACHMENT_SIZE)
        }
        "application/pdf" if provider == AgentProviderId::Claude => Ok(MAX_ATTACHMENT_SIZE),
        "application/pdf" => Err("PDF attachments require Claude Code.".into()),
        _ => Err("Attach a Markdown, TeX, plain text, PDF, PNG, JPEG, GIF, or WebP file.".into()),
    }
}

fn attachment_parts(attachments: &[AttachmentInput]) -> Vec<AgentPart> {
    attachments
        .iter()
        .filter_map(|attachment| {
            let url = attachment.data_url.clone()?;
            let id = uuid::Uuid::new_v4().to_string();
            let mime = attachment.mime.clone();
            let filename = attachment.filename.clone();
            Some(if mime.starts_with("image/") {
                AgentPart::Image {
                    id,
                    url,
                    mime,
                    filename: Some(filename),
                }
            } else {
                AgentPart::Document {
                    id,
                    url,
                    mime,
                    filename,
                }
            })
        })
        .collect()
}

async fn resolve_attachments(
    project: &std::sync::Mutex<super::fs::ProjectState>,
    project_path: &str,
    provider: AgentProviderId,
    attachments: Vec<AttachmentInput>,
) -> Result<Vec<AttachmentInput>, String> {
    if attachments.len() > 10 {
        return Err("At most 10 attachments are allowed".into());
    }
    let project = if attachments
        .iter()
        .any(|attachment| attachment.file_path.is_some())
    {
        std::path::PathBuf::from(super::fs::require_open_project(project, project_path)?)
    } else {
        std::path::PathBuf::new()
    };
    tokio::task::spawn_blocking(move || {
        let mut total_bytes = 0;
        attachments
            .into_iter()
            .map(|mut attachment| {
                let limit = attachment_size_limit(provider, &attachment.mime)?;
                let name = if attachment.filename.chars().any(char::is_control) {
                    "Attachment"
                } else {
                    &attachment.filename
                };
                let bytes = if let Some(path) = attachment.file_path.take() {
                    super::fs::read_project_attachment(
                        &project,
                        std::path::Path::new(&path),
                        limit as u64,
                    )
                    .map_err(|error| format!("Could not attach {name}: {error}"))?
                } else {
                    let data = attachment
                        .data_url
                        .as_deref()
                        .ok_or("Attachment missing data")?;
                    if data.len() > limit.div_ceil(3) * 4 + 1024 {
                        return Err(format!("{name} exceeds the {limit}-byte limit."));
                    }
                    let (mime, bytes) = binary::decode_data_url(data)?;
                    if mime != attachment.mime {
                        return Err(format!("{name} has a mismatched file type."));
                    }
                    bytes
                };
                if bytes.len() > limit {
                    return Err(format!("{name} exceeds the {limit}-byte limit."));
                }
                if attachment.mime == "application/pdf" && !bytes.starts_with(b"%PDF-") {
                    return Err(format!("{name} is not a PDF."));
                }
                if is_text_attachment(&attachment.mime) && std::str::from_utf8(&bytes).is_err() {
                    return Err(format!("{name} must be UTF-8 text."));
                }
                total_bytes += bytes.len();
                if total_bytes > MAX_ATTACHMENT_SIZE {
                    return Err("Attachments must total 20 MB or less.".into());
                }
                attachment.data_url = Some(format!(
                    "data:{};base64,{}",
                    attachment.mime,
                    binary::encode_base64(&bytes),
                ));
                Ok(attachment)
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

fn is_text_attachment(mime: &str) -> bool {
    matches!(mime, "text/plain" | "text/markdown" | "application/x-tex")
}

fn attachment_text(attachment: &AttachmentInput) -> Result<String, String> {
    let (_, bytes) = binary::decode_data_url(
        attachment
            .data_url
            .as_deref()
            .ok_or("Attachment missing data")?,
    )?;
    let text = String::from_utf8(bytes).map_err(|_| "Attachment must be UTF-8 text")?;
    Ok(format!(
        "Attached file: {}\n\n{}",
        attachment.filename, text
    ))
}

fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedTarget {
    id: String,
    provider_id: AgentProviderId,
    workspace: String,
    model: Option<String>,
    reasoning_effort: Option<String>,
}

impl QueuedTarget {
    fn message_id(&self) -> Result<uuid::Uuid, String> {
        uuid::Uuid::parse_str(&self.id)
            .ok()
            .filter(|id| id.to_string() == self.id)
            .ok_or_else(|| "Invalid queued message ID".into())
    }

    fn validate_checkout(&self, summary: &types::ThreadSummary) -> Result<(), String> {
        if summary.effective_workspace_path() != self.workspace {
            return Err("The thread moved to another folder after this message was queued.".into());
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn agent_snapshot_attachments(
    app: AppHandle,
    project_path: String,
    provider_id: AgentProviderId,
    attachments: Vec<AttachmentInput>,
) -> Result<Vec<AttachmentInput>, String> {
    provider_id.require_enabled()?;
    resolve_attachments(&app.state(), &project_path, provider_id, attachments).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_send_message(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    content: String,
    attachments: Option<Vec<AttachmentInput>>,
    review_message_id: Option<String>,
    display_text: Option<String>,
    display_label: Option<String>,
    queue: Option<QueuedTarget>,
) -> Result<(), String> {
    dispatch_message(
        app,
        state.clone(),
        project_path,
        thread_id,
        content,
        attachments,
        review_message_id,
        display_text,
        display_label,
        None,
        queue.as_ref(),
    )
    .await
}

pub(super) const THREAD_BUSY: &str = "This thread already has a turn in progress";

async fn dispatch_queued_child(
    app: &AppHandle,
    session: &orchestration::Session,
    thread_id: &str,
    queue_id: &str,
    content: String,
) -> Result<(), String> {
    dispatch_message(
        app.clone(),
        app.state(),
        session.scope.project.clone(),
        thread_id.to_string(),
        content,
        None,
        None,
        None,
        Some("Parent agent".into()),
        Some((session, queue_id)),
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_message(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    content: String,
    attachments: Option<Vec<AttachmentInput>>,
    review_message_id: Option<String>,
    display_text: Option<String>,
    display_label: Option<String>,
    queued: Option<(&orchestration::Session, &str)>,
    queue: Option<&QueuedTarget>,
) -> Result<(), String> {
    let _lifecycle = state.lifecycle.read().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _turn_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id).await;
    dispatch_message_in_thread(
        app,
        state.clone(),
        project_path,
        thread_id,
        content,
        attachments,
        review_message_id,
        display_text,
        display_label,
        queued,
        None,
        queue,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_message_in_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    content: String,
    attachments: Option<Vec<AttachmentInput>>,
    review_message_id: Option<String>,
    display_text: Option<String>,
    display_label: Option<String>,
    queued: Option<(&orchestration::Session, &str)>,
    claim: Option<orchestration::DispatchClaim<'_>>,
    queue: Option<&QueuedTarget>,
) -> Result<(), String> {
    super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let initial = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or("Thread not found")?;
    let queue_id = queue.map(QueuedTarget::message_id).transpose()?;
    if queue.is_some_and(|request| initial.messages.iter().any(|message| message.id == request.id)) {
        return Ok(());
    }
    let provider = initial.summary.provider_id;
    let atts = resolve_attachments(
        &app.state(),
        &project_path,
        provider,
        attachments.unwrap_or_default(),
    )
    .await?;
    let configs = load_provider_settings(&app).await?;
    let display_text = normalize_optional_text(display_text);
    let display_label = normalize_optional_text(display_label);

    let mut user_parts = attachment_parts(&atts);
    if !content.is_empty() {
        user_parts.push(AgentPart::Text {
            id: uuid::Uuid::new_v4().to_string(),
            text: content.clone(),
        });
    }

    let review_message_id = review_message_id
        .map(|id| {
            uuid::Uuid::parse_str(&id)
                .ok()
                .filter(|uuid| uuid.to_string() == id)
                .ok_or("Invalid review message ID")
        })
        .transpose()?;

    let user_msg = AgentMessage {
        id: review_message_id
            .or(queue_id)
            .unwrap_or_else(uuid::Uuid::new_v4)
            .to_string(),
        role: "user".to_string(),
        created_at: now_millis(),
        completed_at: Some(now_millis()),
        provider_id: None,
        model: None,
        parts: user_parts,
        changed_files: Vec::new(),
        error: None,
        display_text,
        display_label,
    };

    let review_turn = review_message_id.map(|_| ReviewTurn {
        project_path: project_path.clone(),
        thread_id: thread_id.clone(),
        message_id: user_msg.id.clone(),
    });
    let mut thread = {
        let _policy = state.orchestration.policy.lock().await;
        let _restore_guard = super::checkpoints::RESTORE_GATE.lock().await;
        let _wt_guard =
            worktree::acquire_thread_lock(&state.worktree_locks, &project_path, &thread_id).await;
        let current = store
            .get_thread(&project_path, &thread_id)
            .await?
            .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;
        if let Some(request) = queue {
            request.validate_checkout(&current.summary)?;
            if current.summary.provider_id != request.provider_id {
                return Err("The provider changed after this message was queued.".into());
            }
        }
        for attachment in &atts {
            attachment_size_limit(current.summary.provider_id, &attachment.mime)?;
        }
        if current.summary.archived {
            return Err("Open an active thread before sending a message.".into());
        }
        if orchestration::is_active(&current.summary.status) && !claim.is_some_and(|c| c.reserved())
        {
            return Err(THREAD_BUSY.to_string());
        }
        if let Some((scope, id)) = queued {
            orchestration::validate_queued(&app, &store, scope, &thread_id, id).await?;
        }
        if let Some(claim) = claim {
            claim.validate(&app, &store, &current.summary).await?;
        }
        orchestration::validate_dispatch(
            &store,
            &current.summary,
            claim.is_some_and(|c| c.reserved()),
        )
        .await?;
        state
            .orchestration
            .mcp
            .revoke(&project_path, &thread_id)
            .await;
        if review_turn.is_some() && current.messages.iter().any(|msg| msg.id == user_msg.id) {
            return Err("This review turn was already dispatched".to_string());
        }
        if let Some(turn) = &review_turn {
            let receipt = review_receipt_path(&app, &turn.message_id)?;
            if state
                .review_turns
                .lock()
                .await
                .contains_key(&turn.message_id)
                || tokio::fs::try_exists(receipt)
                    .await
                    .map_err(|error| error.to_string())?
            {
                return Err("This review message ID was already used".into());
            }
        }
        let updated = store
            .mutate_thread(&project_path, &thread_id, |t| {
                ThreadStore::append_message_to_thread(t, user_msg.clone());
                t.summary.status = "running".to_string();
                t.summary.last_turn_cancelled = false;
                ThreadStore::set_pending_interaction(t, None);
            })
            .await?
            .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;
        if let Some(turn) = &review_turn {
            state
                .review_turns
                .lock()
                .await
                .insert(turn.message_id.clone(), turn.clone());
        }
        updated
    };

    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: thread.summary.clone(),
        },
    );
    let user_msg_id = user_msg.id.clone();
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::MessageAdded {
            thread_id: thread_id.clone(),
            message: user_msg,
        },
    );
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::TurnStatus {
            thread_id: thread_id.clone(),
            message_id: None,
            status: "running".to_string(),
            error: None,
        },
    );

    if let Some(request) = queue {
        thread.summary.model = request.model.clone();
        thread.summary.reasoning_effort = request.reasoning_effort.clone();
    }

    capture_turn_checkpoint(&thread.summary, &user_msg_id, "before").await;

    let verify_launch = || async {
        if let Some(claim) = claim {
            claim
                .validate_session(&app, &store, &thread.summary)
                .await?;
        }
        if let Some((session, id)) = queued {
            orchestration::validate_queued(&app, &store, session, &thread_id, id).await?;
        }
        Ok::<_, String>(())
    };
    let workspace = std::path::Path::new(thread.summary.effective_workspace_path());
    let approve_binary = |binary: Option<String>| async {
        match binary.filter(|path| !path.trim().is_empty()) {
            Some(path) => approve_custom_command(
                &app,
                &state,
                &path,
                &[],
                Some(workspace),
                prohibit_antigravity_command(thread.summary.lineage_kind),
            )
            .await
            .map(Some),
            None => Ok(None),
        }
    };
    let dispatch_res = async {
        match thread.summary.provider_id {
            AgentProviderId::Claude => {
                let custom_bin = find_custom_config(&configs, AgentProviderId::Claude)
                    .and_then(|c| c.binary_path.as_deref());
                let existing = state.claude_sessions.lock().await.get(&thread_id).cloned();
                let compatible_existing = match existing {
                    Some(h) if h.is_compatible_with(&thread.summary).await => Some(h),
                    Some(stale) => {
                        state.claude_sessions.lock().await.remove(&thread_id);
                        stale.kill().await;
                        None
                    }
                    None => None,
                };
                let handle = if let Some(h) = compatible_existing {
                    h
                } else {
                    let custom_bin = approve_binary(custom_bin.map(str::to_owned)).await?;
                    verify_launch().await?;
                    super::fs::require_open_project(&app.state(), &project_path)?;
                    store.workspace_root(&project_path, &thread.summary)?;
                    let spawned = spawn_claude_session(
                        app.clone(),
                        store.clone(),
                        state.rate_limit_cache.clone(),
                        state.claude_sessions.clone(),
                        &thread,
                        custom_bin.as_deref(),
                        None,
                    )
                    .await?;
                    state
                        .claude_sessions
                        .lock()
                        .await
                        .insert(thread_id.clone(), spawned.clone());
                    spawned
                };
                super::fs::require_open_project(&app.state(), &project_path)?;
                store.workspace_root(&project_path, &thread.summary)?;
                let registration = state
                    .orchestration
                    .mcp
                    .register(&app, &thread.summary)
                    .await?;
                let supported = handle.configure_delegation(registration).await;
                orchestration::update_support(&app, &store, &thread.summary, supported).await;
                if !supported {
                    state
                        .orchestration
                        .mcp
                        .revoke(&project_path, &thread_id)
                        .await;
                }
                verify_launch().await?;
                handle
                    .send_turn(
                        &content,
                        &atts,
                        review_turn.clone(),
                        Some(user_msg_id.clone()),
                    )
                    .await
            }
            AgentProviderId::Codex => {
                let custom_bin = find_custom_config(&configs, AgentProviderId::Codex)
                    .and_then(|c| c.binary_path.as_deref());
                let custom_bin = approve_binary(custom_bin.map(str::to_owned)).await?;
                verify_launch().await?;
                let bin = find_cli_binary(&["codex"], custom_bin.as_deref())
                    .await
                    .ok_or_else(|| "Codex CLI ('codex') not found.".to_string())?;
                let client = state
                    .ensure_thread_codex(&app, &store, &thread.summary, &bin)
                    .await?;
                super::fs::require_open_project(&app.state(), &project_path)?;
                store.workspace_root(&project_path, &thread.summary)?;
                verify_launch().await?;
                client
                    .start_turn(&app, &store, &thread, &content, &atts, review_turn.clone())
                    .await
            }
            AgentProviderId::Antigravity
            | AgentProviderId::CustomAcp
            | AgentProviderId::Grok
            | AgentProviderId::OpenCode => {
                let client =
                    ensure_acp_client_for_thread(&app, &state, &store, &thread, &configs).await?;
                super::fs::require_open_project(&app.state(), &project_path)?;
                store.workspace_root(&project_path, &thread.summary)?;
                verify_launch().await?;
                client
                    .start_prompt(
                        app.clone(),
                        store.clone(),
                        &thread,
                        &content,
                        &atts,
                        review_turn.clone(),
                    )
                    .await
            }
        }
    }
    .await;

    if let Err(err) = dispatch_res {
        state
            .orchestration
            .mcp
            .revoke(&project_path, &thread_id)
            .await;
        kill_thread_provider(&state, &thread).await;
        let err = orchestration_mcp::redact(&err);
        if let Some(turn) = review_turn {
            turn.finish(&app, false, None).await;
        }
        let _ = store
            .mutate_thread(&project_path, &thread_id, |t| {
                t.summary.status = "error".to_string();
                if let Some(message) = t.messages.iter_mut().find(|m| m.id == user_msg_id) {
                    message.error = Some(err.clone());
                }
            })
            .await;
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::TurnStatus {
                thread_id,
                message_id: Some(user_msg_id),
                status: "error".to_string(),
                error: Some(err.clone()),
            },
        );
        return Err(err);
    }

    Ok(())
}

async fn ensure_acp_client_for_thread(
    app: &AppHandle,
    state: &AgentManagerState,
    store: &Arc<ThreadStore>,
    thread: &AgentThread,
    configs: &[ProviderCustomConfig],
) -> Result<AcpClient, String> {
    thread.summary.provider_id.require_enabled()?;
    let key = format!("{:?}:{}", thread.summary.provider_id, thread.summary.id);
    let existing = state.acp_clients.lock().await.get(&key).cloned();
    if let Some(existing) = existing {
        if thread.summary.provider_id != AgentProviderId::CustomAcp
            && !thread.summary.allow_agent_delegation
            && !existing.delegation_enabled
        {
            return Ok(existing);
        }
        state.acp_clients.lock().await.remove(&key);
        existing.kill().await;
    }

    let cfg = find_custom_config(configs, thread.summary.provider_id);
    let (bin_path, args) = match thread.summary.provider_id {
        provider @ (AgentProviderId::Antigravity
        | AgentProviderId::Grok
        | AgentProviderId::OpenCode) => {
            let (names, default_args) = provider
                .acp_launch()
                .ok_or("Unsupported ACP provider")?;
            let custom_bin = cfg.and_then(|c| c.binary_path.as_deref());
            let custom_bin = approved_custom_binary(app, state, custom_bin).await?;
            let bin = find_cli_binary(names, custom_bin.as_deref())
                .await
                .ok_or_else(|| {
                    format!(
                        "{} CLI ('{}') not found. Install it, then run `{}`.",
                        provider.display_name(),
                        names[0],
                        provider.login_command()
                    )
                })?;
            let mut args: Vec<String> = default_args.iter().map(|arg| arg.to_string()).collect();
            if thread.summary.runtime_mode == RuntimeMode::FullAccess {
                match provider {
                    AgentProviderId::Antigravity => {
                        args.push("--dangerously-skip-permissions".to_string())
                    }
                    // Grok takes its approval flag before the transport subcommand.
                    AgentProviderId::Grok => args.insert(1, "--always-approve".to_string()),
                    _ => {}
                }
            }
            (bin, args)
        }
        AgentProviderId::CustomAcp => {
            let cmd = cfg
                .and_then(|c| c.custom_command.as_deref())
                .ok_or_else(|| "Custom ACP command is not configured.".to_string())?;
            let args = cfg.and_then(|c| c.custom_args.clone()).unwrap_or_default();
            let workspace = store.workspace_root(&thread.summary.project_path, &thread.summary)?;
            let bin = approve_custom_command(
                app,
                state,
                cmd,
                &args,
                Some(&workspace),
                prohibit_antigravity_command(thread.summary.lineage_kind),
            )
            .await?;
            (bin, args)
        }
        _ => return Err("Unsupported ACP provider".to_string()),
    };

    super::fs::require_open_project(&app.state(), &thread.summary.project_path)?;
    store.workspace_root(&thread.summary.project_path, &thread.summary)?;
    let client = AcpClient::spawn(
        app.clone(),
        store.clone(),
        &bin_path,
        &args,
        &thread.summary,
    )
    .await?;
    state.acp_clients.lock().await.insert(key, client.clone());
    Ok(client)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_steer_turn(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    content: String,
    attachments: Option<Vec<AttachmentInput>>,
    display_text: Option<String>,
    display_label: Option<String>,
) -> Result<(), String> {
    steer_turn(
        app,
        state,
        project_path,
        thread_id,
        content,
        attachments,
        display_text,
        display_label,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn steer_turn(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    content: String,
    attachments: Option<Vec<AttachmentInput>>,
    display_text: Option<String>,
    display_label: Option<String>,
    authorization: Option<&orchestration::ControlAuthorization<'_>>,
) -> Result<(), String> {
    let _lifecycle = state.lifecycle.read().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let _turn_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id).await;
    let thread = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;
    if !matches!(thread.summary.status.as_str(), "running" | "retry") {
        return Err("There is no working turn to steer.".into());
    }
    let atts = resolve_attachments(
        &app.state(),
        &project_path,
        thread.summary.provider_id,
        attachments.unwrap_or_default(),
    )
    .await?;
    let display_text = normalize_optional_text(display_text);
    let display_label = normalize_optional_text(display_label);

    let policy = state.orchestration.policy.lock().await;
    if let Some(authorization) = authorization {
        authorization
            .validate(&app, &store, &thread.summary)
            .await?;
    }
    if thread.summary.provider_id == AgentProviderId::Codex {
        let client = state
            .codex_threads
            .lock()
            .await
            .get(&thread_id)
            .cloned()
            .ok_or("No active Codex connection")?;
        client.steer_turn(&app, &thread, &content, &atts).await?;

        let mut parts = attachment_parts(&atts);
        if !content.is_empty() {
            parts.push(AgentPart::Text {
                id: uuid::Uuid::new_v4().to_string(),
                text: content.clone(),
            });
        }
        let user_msg = AgentMessage {
            id: uuid::Uuid::new_v4().to_string(),
            role: "user".to_string(),
            created_at: now_millis(),
            completed_at: Some(now_millis()),
            provider_id: None,
            model: None,
            parts,
            changed_files: Vec::new(),
            error: None,
            display_text,
            display_label: display_label.or_else(|| Some("Steer".into())),
        };
        let _ = store
            .mutate_thread(&project_path, &thread_id, |t| {
                ThreadStore::append_message_to_thread(t, user_msg.clone());
            })
            .await;
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::MessageAdded {
                thread_id: thread_id.clone(),
                message: user_msg,
            },
        );
        return Ok(());
    }

    // Providers without in-place steering settle the old turn before following up.
    state
        .orchestration
        .mcp
        .revoke(&project_path, &thread_id)
        .await;
    kill_thread_provider(&state, &thread).await;
    settle_stopped(&app, &store, &thread.summary).await?;
    drop(policy);
    let display_label = display_label.map(|label| {
        if label == "Steer" {
            "Steered turn".into()
        } else {
            label
        }
    });
    dispatch_message_in_thread(
        app,
        state.clone(),
        project_path,
        thread_id,
        content,
        Some(atts),
        None,
        display_text,
        display_label,
        None,
        authorization.map(|auth| orchestration::DispatchClaim::Steered(auth.session)),
        None,
    )
    .await
}

#[tauri::command]
pub async fn agent_interrupt_turn(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
) -> Result<(), String> {
    stop_turn(app, state, project_path, thread_id, None).await
}

async fn stop_turn(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    authorization: Option<&orchestration::ControlAuthorization<'_>>,
) -> Result<(), String> {
    let _lifecycle = state.lifecycle.write().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    if let Some(authorization) = authorization {
        let summary = store
            .get_thread_summary(&project_path, &thread_id)
            .await?
            .ok_or("Child thread is unavailable.")?;
        authorization.validate(&app, &store, &summary).await?;
    }
    stop_subtree(
        &app,
        &state,
        &store,
        &project_path,
        &thread_id,
        authorization.is_some(),
    )
    .await
}

async fn stop_subtree(
    app: &AppHandle,
    state: &AgentManagerState,
    store: &ThreadStore,
    project: &str,
    id: &str,
    same_checkout_only: bool,
) -> Result<(), String> {
    let threads = store.list_threads(project).await?;
    let mut subtree = orchestration::subtree(&threads, id);
    if same_checkout_only {
        let workspace = threads
            .iter()
            .find(|thread| thread.id == id)
            .ok_or("Thread is unavailable.")?
            .workspace_path
            .as_deref();
        subtree.retain(|thread| thread.workspace_path.as_deref() == workspace);
    }
    if subtree.is_empty() {
        return Err("Thread is unavailable.".into());
    }
    state
        .lifecycle_generation
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    for thread in &subtree {
        state.orchestration.mcp.revoke(project, &thread.id).await;
        orchestration::clear_queue(state, project, &thread.id).await;
    }
    for summary in subtree {
        if let Some(turn) = state.active_review_turn(project, &summary.id).await {
            turn.finish(app, false, None).await;
        }
        if let Some(thread) = store.get_thread(project, &summary.id).await? {
            kill_thread_provider(state, &thread).await;
        }
        settle_stopped(app, store, &summary).await?;
    }
    Ok(())
}

async fn kill_thread_provider(state: &AgentManagerState, thread: &AgentThread) {
    let id = &thread.summary.id;
    let claude = state.claude_sessions.lock().await.remove(id);
    let codex = state.codex_threads.lock().await.remove(id);
    let key = format!("{:?}:{id}", thread.summary.provider_id);
    let acp = state.acp_clients.lock().await.remove(&key);
    if let Some(client) = claude {
        client.kill().await;
    }
    if let Some(client) = codex {
        if orchestration::is_active(&thread.summary.status) {
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                client.interrupt_turn(thread),
            )
            .await;
        }
        client.kill().await;
    }
    if let Some(client) = acp {
        client.kill().await;
    }
}

async fn settle_stopped(
    app: &AppHandle,
    store: &ThreadStore,
    summary: &ThreadSummary,
) -> Result<(), String> {
    let project = &summary.project_path;
    let id = &summary.id;
    let active = orchestration::is_active(&summary.status);
    if !active && summary.queued_agent_turns == 0 {
        return Ok(());
    }
    if let Some(updated) = store
        .mutate_thread(project, id, |t| {
            t.summary.queued_agent_turns = 0;
            if active {
                t.summary.status = "idle".into();
                t.summary.last_turn_cancelled = true;
                ThreadStore::set_pending_interaction(t, None);
            }
        })
        .await?
    {
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::ThreadUpdated {
                thread: updated.summary,
            },
        );
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::TurnStatus {
                thread_id: id.clone(),
                message_id: None,
                status: "idle".into(),
                error: None,
            },
        );
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_compact_thread(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
) -> Result<(), String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let thread = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;
    match thread.summary.provider_id {
        AgentProviderId::Claude => {
            agent_send_message(
                app,
                state,
                project_path,
                thread_id,
                "/compact".into(),
                None,
                None,
                None,
                None,
                None,
            )
            .await
        }
        AgentProviderId::Codex => {
            let _lifecycle = state.lifecycle.read().await;
            let _thread_guard =
                worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id)
                    .await;
            super::fs::require_open_project(&app.state(), &project_path)?;
            let thread = store
                .get_thread(&project_path, &thread_id)
                .await?
                .ok_or("Thread is unavailable.")?;
            if thread.summary.archived || orchestration::is_active(&thread.summary.status) {
                return Err("Open an idle thread to compact it.".into());
            }
            let configs = load_provider_settings(&app).await?;
            let custom_bin = find_custom_config(&configs, AgentProviderId::Codex)
                .and_then(|c| c.binary_path.as_deref());
            let custom_bin = approved_custom_binary(&app, &state, custom_bin).await?;
            let bin = find_cli_binary(&["codex"], custom_bin.as_deref())
                .await
                .ok_or("Codex CLI not found")?;
            let mut thread = thread;
            thread.summary.allow_agent_delegation = false;
            state
                .orchestration
                .mcp
                .revoke(&project_path, &thread_id)
                .await;
            let client = state
                .ensure_thread_codex(&app, &store, &thread.summary, &bin)
                .await?;
            let codex_tid = client.ensure_thread(&app, &store, &thread).await?;
            client.compact_thread(&codex_tid).await
        }
        AgentProviderId::Antigravity
            | AgentProviderId::CustomAcp
            | AgentProviderId::Grok
            | AgentProviderId::OpenCode => {
            Err("Compact is not supported by this ACP provider.".to_string())
        }
    }
}

fn require_pending_interaction(thread: &AgentThread, id: &str) -> Result<(), String> {
    if thread
        .pending_interaction
        .as_ref()
        .is_some_and(|pending| pending.id() == id && pending.thread_id() == thread.summary.id)
    {
        return Ok(());
    }
    Err("This interaction is no longer pending for this thread".into())
}

fn plan_exit_update(persisted: Option<AgentThread>) -> Result<AgentStreamEvent, String> {
    Ok(AgentStreamEvent::ThreadUpdated {
        thread: persisted
            .ok_or("Thread not found after plan approval")?
            .summary,
    })
}

#[tauri::command]
pub async fn agent_respond_interaction(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    interaction_id: String,
    response: InteractionResponse,
) -> Result<(), String> {
    let _lifecycle = state.lifecycle.read().await;
    let _thread_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id).await;
    let _policy = state.orchestration.policy.lock().await;
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let thread = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    require_pending_interaction(&thread, &interaction_id)?;

    let exits_claude_plan = thread.summary.provider_id == AgentProviderId::Claude
        && matches!(
            thread.pending_interaction,
            Some(types::PendingInteraction::PlanApproval { .. })
        )
        && matches!(
            &response,
            InteractionResponse::PlanDecision { approved: true, .. }
        );
    if exits_claude_plan {
        let mut next = thread.summary.clone();
        next.interaction_mode = InteractionMode::Default;
        orchestration::validate_update(&store, &next).await?;
    }

    match thread.summary.provider_id {
        AgentProviderId::Claude => {
            let handle = state
                .claude_sessions
                .lock()
                .await
                .get(&thread_id)
                .cloned()
                .ok_or_else(|| "Claude session not active".to_string())?;
            handle
                .respond_interaction(&interaction_id, &response, thread.summary.runtime_mode)
                .await?;
        }
        AgentProviderId::Codex => {
            let client = state
                .codex_threads
                .lock()
                .await
                .get(&thread_id)
                .cloned()
                .ok_or_else(|| "Codex app-server not active".to_string())?;
            client
                .respond_interaction(&project_path, &thread_id, &interaction_id, &response)
                .await?;
        }
        AgentProviderId::Antigravity
            | AgentProviderId::CustomAcp
            | AgentProviderId::Grok
            | AgentProviderId::OpenCode => {
            let key = format!("{:?}:{}", thread.summary.provider_id, thread.summary.id);
            let client = state
                .acp_clients
                .lock()
                .await
                .get(&key)
                .cloned()
                .ok_or_else(|| "ACP session not active".to_string())?;
            client
                .respond_permission(&interaction_id, &response)
                .await?;
        }
    }

    let persisted = store
        .mutate_thread(&project_path, &thread_id, |t| {
            if exits_claude_plan {
                t.summary.interaction_mode = InteractionMode::Default;
            }
            if require_pending_interaction(t, &interaction_id).is_ok() {
                ThreadStore::set_pending_interaction(t, None);
                t.summary.status = "running".to_string();
            }
        })
        .await;
    if exits_claude_plan {
        let event = plan_exit_update(persisted?)?;
        let _ = app.emit_to("main", "agent-event", event);
    }
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::InteractionResolved {
            thread_id: thread_id.clone(),
            interaction_id,
        },
    );
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::TurnStatus {
            thread_id,
            message_id: None,
            status: "running".to_string(),
            error: None,
        },
    );

    Ok(())
}

#[tauri::command]
pub async fn agent_one_shot_prompt(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    provider_id: AgentProviderId,
    model: Option<String>,
    prompt: String,
) -> Result<String, String> {
    provider_id.require_enabled()?;
    let project = app.state::<std::sync::Mutex<super::fs::ProjectState>>();
    let project_path = super::fs::require_open_project(&project, &project_path)?;
    let custom_binary_path = approved_custom_binary(
        &app,
        &state,
        find_custom_config(&load_provider_settings(&app).await?, provider_id)
            .and_then(|config| config.binary_path.as_deref()),
    )
    .await?;
    match provider_id {
        AgentProviderId::Claude => {
            run_claude_one_shot(
                &project_path,
                model.as_deref(),
                &prompt,
                custom_binary_path.as_deref(),
            )
            .await
        }
        AgentProviderId::Codex => {
            run_codex_one_shot(
                &project_path,
                model.as_deref(),
                &prompt,
                custom_binary_path.as_deref(),
            )
            .await
        }
        AgentProviderId::Antigravity => {
            let bin = find_cli_binary(&["agy"], custom_binary_path.as_deref())
                .await
                .ok_or_else(|| "Antigravity CLI ('agy') not found.".to_string())?;
            let mut args = vec![
                "-p".to_string(),
                prompt,
                "--output-format".to_string(),
                "json".to_string(),
            ];
            if let Some(ref m) = model {
                if !m.trim().is_empty() {
                    args.push("--model".to_string());
                    args.push(m.clone());
                }
            }
            let out = tokio::time::timeout(
                tokio::time::Duration::from_secs(60),
                binary::spawn_cli_command(&bin, &args, &project_path)
                    .await
                    .output(),
            )
            .await
            .map_err(|_| "Antigravity prompt timed out".to_string())?
            .map_err(|e| format!("Failed to run agy: {}", e))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            let raw = String::from_utf8_lossy(&out.stdout);
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(res) = val.get("result").and_then(|v| v.as_str()) {
                    return Ok(res.trim().to_string());
                }
            }
            Ok(raw.trim().to_string())
        }
        AgentProviderId::Grok | AgentProviderId::OpenCode => {
            let (names, _) = provider_id
                .acp_launch()
                .ok_or("Unsupported ACP provider")?;
            let bin = find_cli_binary(names, custom_binary_path.as_deref())
                .await
                .ok_or_else(|| format!("{} CLI not found.", provider_id.display_name()))?;
            let mut args = if provider_id == AgentProviderId::Grok {
                vec!["-p".to_string(), prompt]
            } else {
                vec!["run".to_string(), prompt]
            };
            if let Some(m) = model
                .as_deref()
                .map(str::trim)
                .filter(|m| !m.is_empty() && *m != acp::PROVIDER_DEFAULT_MODEL)
            {
                args.push("--model".to_string());
                args.push(m.to_string());
            }
            let out = tokio::time::timeout(
                tokio::time::Duration::from_secs(90),
                binary::spawn_cli_command(&bin, &args, &project_path)
                    .await
                    .kill_on_drop(true)
                    .output(),
            )
            .await
            .map_err(|_| format!("{} prompt timed out", provider_id.display_name()))?
            .map_err(|e| format!("Failed to run {}: {e}", names[0]))?;
            if !out.status.success() {
                return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
            }
            Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
        }
        AgentProviderId::CustomAcp => {
            Err("One-shot prompt is not supported for Custom ACP.".to_string())
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn agent_delegate_thread(
    app: AppHandle,
    project_path: String,
    parent_thread_id: String,
    provider_id: AgentProviderId,
    brief: String,
    model: Option<String>,
    reasoning_effort: Option<String>,
    interaction_mode: Option<InteractionMode>,
    runtime_mode: Option<RuntimeMode>,
    title: Option<String>,
    attachments: Option<Vec<AttachmentInput>>,
    display_text: Option<String>,
    display_label: Option<String>,
    separate_copy: Option<bool>,
    queue: Option<QueuedTarget>,
) -> Result<delegation::ChildResult, String> {
    delegation::delegate_task(
        &app,
        delegation::DelegateTask {
            project_path,
            parent_thread_id,
            provider_id,
            brief,
            model,
            reasoning_effort,
            interaction_mode,
            runtime_mode,
            title,
            attachments,
            display_text,
            display_label,
            queue,
            separate_copy: separate_copy.unwrap_or(false),
        },
    )
    .await
}

#[tauri::command]
pub async fn agent_set_thread_schedule(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    schedule: Option<ThreadSchedule>,
) -> Result<ThreadSummary, String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    if let Some(ref sched) = schedule {
        if sched.prompt.trim().is_empty() {
            return Err("Schedule prompt cannot be empty".to_string());
        }
        if sched.repeat_interval_ms.is_some_and(|ms| ms <= 0) {
            return Err("Schedule repeatIntervalMs must be positive".to_string());
        }
    }
    let store = state.get_store(&app).await?;
    let updated = store
        .mutate_thread(&project_path, &thread_id, |t| {
            t.summary.schedule = schedule;
        })
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: updated.summary.clone(),
        },
    );
    Ok(updated.summary)
}

#[tauri::command]
pub async fn agent_run_due_schedules(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
) -> Result<Vec<ScheduleRunResult>, String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let now = now_millis();
    let claimed = store.claim_due_schedules(&project_path, now).await?;
    let mut results = Vec::with_capacity(claimed.len());

    for (thread_id, sched) in claimed {
        let send_res = agent_send_message(
            app.clone(),
            state.clone(),
            project_path.clone(),
            thread_id.clone(),
            sched.prompt,
            None,
            None,
            None,
            None,
            None,
        )
        .await;

        match send_res {
            Ok(()) => {
                if sched.repeat_interval_ms.is_some() {
                    if let Ok(Some(updated)) = store
                        .mutate_thread(&project_path, &thread_id, |t| {
                            if let Some(ref mut s) = t.summary.schedule {
                                s.last_result = Some("ok".to_string());
                            }
                        })
                        .await
                    {
                        let _ = app.emit_to(
                            "main",
                            "agent-event",
                            AgentStreamEvent::ThreadUpdated {
                                thread: updated.summary,
                            },
                        );
                    }
                }
                results.push(ScheduleRunResult {
                    thread_id,
                    ok: true,
                    error: None,
                });
            }
            Err(err) => {
                if let Ok(Some(updated)) = store
                    .mutate_thread(&project_path, &thread_id, |t| {
                        if let Some(ref mut s) = t.summary.schedule {
                            s.last_result = Some(format!("error: {}", err));
                        }
                    })
                    .await
                {
                    let _ = app.emit_to(
                        "main",
                        "agent-event",
                        AgentStreamEvent::ThreadUpdated {
                            thread: updated.summary,
                        },
                    );
                }
                results.push(ScheduleRunResult {
                    thread_id,
                    ok: false,
                    error: Some(err),
                });
            }
        }
    }

    Ok(results)
}

#[tauri::command]
pub async fn agent_shutdown_all(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
) -> Result<(), String> {
    let _lifecycle = state.lifecycle.write().await;
    state.shutdown_all(&app).await;
    Ok(())
}

#[allow(dead_code)]
fn _unused_json_marker() -> serde_json::Value {
    json!({})
}

#[tauri::command]
pub async fn agent_query_usage_log(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
    project_path: Option<String>,
) -> Result<usage_log::UsageLogQueryResult, String> {
    let project = app.state::<std::sync::Mutex<super::fs::ProjectState>>();
    let project_path = match project_path.as_deref() {
        Some(path) => super::fs::require_open_project(&project, path)?,
        None => super::fs::open_project_path(&project)?,
    };
    let log = state.get_usage_log(&app).await?;
    let result = log.query(start_ms, end_ms, Some(&project_path)).await?;
    super::fs::require_open_project(&project, &project_path)?;
    Ok(result)
}

#[cfg(test)]
mod attachment_limit_tests {
    use super::{types::PendingInteraction, *};

    #[tokio::test]
    async fn plan_exit_updates_the_frontend_with_the_saved_mode() {
        let storage = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(storage.path().into());
        let thread = store
            .create_thread(
                "/paper".into(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Plan,
                RuntimeMode::ApprovalRequired,
                None,
            )
            .await
            .unwrap();
        let saved = store
            .mutate_thread("/paper", &thread.summary.id, |thread| {
                thread.summary.interaction_mode = InteractionMode::Default;
            })
            .await
            .unwrap();
        assert!(matches!(plan_exit_update(saved).unwrap(),
            AgentStreamEvent::ThreadUpdated { thread: updated }
            if updated.id == thread.summary.id && updated.interaction_mode == InteractionMode::Default
        ));
    }

    #[tokio::test]
    async fn root_custom_binary_uses_the_disabled_antigravity_gate() {
        assert_eq!(
            resolve_command_identity("agy", &[], None, prohibit_antigravity_command(None))
                .await
                .unwrap_err(),
            orchestration::ANTIGRAVITY_UNAVAILABLE,
        );
    }

    #[tokio::test]
    async fn interaction_must_be_pending_on_the_requested_thread() {
        let storage = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(storage.path().into());
        let mut thread = store
            .create_thread(
                "/paper".into(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                None,
            )
            .await
            .unwrap();
        assert!(require_pending_interaction(&thread, "prompt").is_err());
        thread.pending_interaction = Some(PendingInteraction::PlanApproval {
            id: "prompt".into(),
            thread_id: "other".into(),
            tool_call_id: None,
            plan_text: String::new(),
        });
        assert!(require_pending_interaction(&thread, "prompt").is_err());
        thread.pending_interaction = Some(PendingInteraction::PlanApproval {
            id: "prompt".into(),
            thread_id: thread.summary.id.clone(),
            tool_call_id: None,
            plan_text: String::new(),
        });
        assert!(require_pending_interaction(&thread, "other").is_err());
        assert!(require_pending_interaction(&thread, "prompt").is_ok());
    }

    #[tokio::test]
    async fn command_identity_is_bound_to_content_and_resolved_checkout() {
        let sandbox = tempfile::tempdir().unwrap();
        let first = sandbox.path().join("one");
        let second = sandbox.path().join("two");
        for folder in [&first, &second] {
            tokio::fs::create_dir(folder).await.unwrap();
            tokio::fs::write(folder.join("adapter"), b"adapter version one")
                .await
                .unwrap();
            tokio::fs::write(folder.join("script"), b"paper script")
                .await
                .unwrap();
        }
        let args = vec!["script".into()];
        let approve = |cwd| resolve_command_identity("./adapter", &args, Some(cwd), true);
        let approved = approve(&first).await.unwrap();
        assert_ne!(approved, approve(&second).await.unwrap());
        tokio::fs::write(first.join("script"), b"changed script")
            .await
            .unwrap();
        assert_ne!(approved, approve(&first).await.unwrap());
        tokio::fs::write(first.join("adapter"), b"changed executable")
            .await
            .unwrap();
        assert_ne!(
            approved.executable_hash,
            approve(&first).await.unwrap().executable_hash
        );
        assert_eq!(
            resolve_command_identity("/tools/antigravity/adapter", &[], None, true)
                .await
                .unwrap_err(),
            orchestration::ANTIGRAVITY_UNAVAILABLE
        );
    }

    #[tokio::test]
    async fn review_receipts_recover_results_only_for_the_dispatching_thread() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("receipt.json");
        let project = "/paper".to_string();
        let message = "copied-message".to_string();
        let parent = "parent".to_string();
        let marker = "ORCHESTRATEX_COMMENT_RESULTS: []";
        assert_eq!(
            review_result_line(&format!("private reply\n{marker}\n")).as_deref(),
            Some(marker)
        );
        assert!(review_result_line(&format!("{marker}\n{marker}")).is_none());
        assert!(
            !load_review_receipt(&file, project.clone(), parent.clone(), message.clone())
                .await
                .unwrap()
                .succeeded
        );

        let receipt = ReviewReceipt {
            project_path: project.clone(),
            thread_id: parent.clone(),
            message_id: message.clone(),
            succeeded: true,
            final_text: Some(marker.into()),
        };
        tokio::fs::write(&file, serde_json::to_vec(&receipt).unwrap())
            .await
            .unwrap();
        let reopened = load_review_receipt(&file, project.clone(), parent.clone(), message.clone())
            .await
            .unwrap();
        assert_eq!(reopened.final_text.as_deref(), Some(marker));
        assert!(
            load_review_receipt(&file, project.clone(), "fork".into(), message.clone())
                .await
                .is_err()
        );

        let state = AgentManagerState::default();
        state.review_turns.lock().await.insert(
            message.clone(),
            ReviewTurn {
                project_path: project.clone(),
                thread_id: parent.clone(),
                message_id: message,
            },
        );
        assert!(state.active_review_turn(&project, "fork").await.is_none());
        assert!(state
            .active_review_turn("/another-project", &parent)
            .await
            .is_none());
        assert!(state.active_review_turn(&project, &parent).await.is_some());
    }

    #[tokio::test]
    async fn document_capabilities_and_validation_match_the_dispatch_provider() {
        let attachment = |mime: &str, bytes: &[u8]| AttachmentInput {
            data_url: Some(format!(
                "data:{mime};base64,{}",
                binary::encode_base64(bytes)
            )),
            file_path: None,
            mime: mime.into(),
            filename: "paper".into(),
        };
        for provider in [AgentProviderId::Claude, AgentProviderId::Codex] {
            let markdown = attachment("text/markdown", b"# Study");
            let tex = attachment("application/x-tex", b"\\section{Study}");
            let inputs =
                resolve_attachments(&Default::default(), ".", provider, vec![markdown, tex])
                    .await
                    .unwrap();
            assert!(attachment_text(&inputs[0]).unwrap().ends_with("# Study"));
            assert!(matches!(
                attachment_parts(&inputs)[0],
                AgentPart::Document { .. }
            ));
        }
        for (provider, bytes) in [
            (AgentProviderId::Codex, b"%PDF-1.5".as_slice()),
            (AgentProviderId::Antigravity, b"%PDF-1.5".as_slice()),
            (AgentProviderId::Claude, b"invalid".as_slice()),
        ] {
            assert!(resolve_attachments(
                &Default::default(),
                ".",
                provider,
                vec![attachment("application/pdf", bytes)]
            )
            .await
            .is_err());
        }
        assert!(resolve_attachments(
            &Default::default(),
            ".",
            AgentProviderId::Claude,
            vec![attachment("application/pdf", b"%PDF-1.5")]
        )
        .await
        .is_ok());
        assert!(resolve_attachments(
            &Default::default(),
            ".",
            AgentProviderId::Claude,
            vec![attachment("text/plain", &[255])]
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn rejects_too_many_attachments() {
        let attachment = AttachmentInput {
            data_url: Some("data:text/plain;base64,YQ==".into()),
            file_path: None,
            mime: "text/plain".into(),
            filename: "a.txt".into(),
        };
        assert!(resolve_attachments(
            &Default::default(),
            ".",
            AgentProviderId::Claude,
            vec![attachment; 11]
        )
        .await
        .is_err());
    }
}

#[tauri::command]
pub async fn agent_checkout_storage(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: Option<String>,
) -> Result<worktree::CheckoutStorage, String> {
    let project = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let thread = match thread_id {
        Some(id) => store.get_thread_summary(&project, &id).await?,
        None => None,
    };
    Ok(worktree::storage_info(&store, &project, thread.as_ref()).await)
}

#[tauri::command]
pub async fn agent_remove_worktree(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
) -> Result<Option<ThreadSummary>, String> {
    let project = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let original = store
        .get_thread_summary(&project, &thread_id)
        .await?
        .filter(worktree::owns_workspace)
        .ok_or("Select a thread that owns a separate copy.")?;
    let dialog = super::util::approval_dialog(
        &app,
        "Remove the separate copy and archive its thread?",
        &[&original.title, original.effective_workspace_path()],
    )?
    .title("Remove separate copy")
    .buttons(tauri_plugin_dialog::MessageDialogButtons::YesNo);
    if !tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .map_err(|error| error.to_string())?
    {
        return Ok(None);
    }
    let _lifecycle = state.lifecycle.write().await;
    super::fs::require_open_project(&app.state(), &project)?;
    let _policy = state.orchestration.policy.lock().await;
    let threads = store.list_threads(&project).await?;
    let thread = threads
        .iter()
        .find(|thread| thread.id == thread_id)
        .filter(|thread| {
            thread.workspace_path == original.workspace_path && worktree::owns_workspace(thread)
        })
        .ok_or("The separate copy changed. Review it again.")?;
    if orchestration::is_active(&thread.status)
        || thread.schedule.is_some()
        || thread.queued_agent_turns > 0
    {
        return Err(
            "Finish active, queued, or scheduled work before removing the separate copy.".into(),
        );
    }
    if threads
        .iter()
        .any(|other| other.id != thread_id && other.workspace_path == thread.workspace_path)
    {
        return Err("Another thread still uses this separate copy.".into());
    }
    let workspace = store.workspace_root(&project, thread)?;
    if let Some(record) = store.get_thread(&project, &thread_id).await? {
        kill_thread_provider(&state, &record).await;
    }
    state.orchestration.mcp.revoke(&project, &thread_id).await;
    worktree::remove_finished_copy(
        std::path::Path::new(&project),
        &workspace,
        thread.workspace_branch.as_deref().ok_or("Missing branch")?,
    )
    .await?;
    let thread = store
        .mutate_thread(&project, &thread_id, |thread| {
            thread.summary.archived = true;
            thread.summary.updated_at = now_millis();
        })
        .await?
        .ok_or("Thread is unavailable.")?;
    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: thread.summary.clone(),
        },
    );
    Ok(Some(thread.summary))
}
