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
use tokio::sync::{oneshot, Mutex};
use types::{
    now_millis, AgentMessage, AgentPart, AgentProviderId, AgentStreamEvent, AgentThread,
    AttachmentInput, InteractionMode, InteractionResponse, ProviderCustomConfig, ProviderStatus,
    RateLimitsSnapshot, RuntimeMode, ScheduleRunResult, ThreadLineageKind, ThreadSchedule,
    ThreadSummary,
};

pub struct AgentManagerState {
    store: Mutex<Option<Arc<ThreadStore>>>,
    usage_log: Mutex<Option<Arc<usage_log::UsageLogStore>>>,
    claude_sessions: Arc<Mutex<HashMap<String, ClaudeSessionHandle>>>,
    codex_client: Arc<Mutex<Option<CodexClient>>>,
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
        let created = Arc::new(ThreadStore::new(dir));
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

    pub async fn shutdown_all(&self) {
        self.orchestration.mcp.revoke_all().await;
        self.orchestration.clear_queues().await;
        let claude_handles: Vec<ClaudeSessionHandle> = {
            let mut guard = self.claude_sessions.lock().await;
            guard.drain().map(|(_, h)| h).collect()
        };
        for h in claude_handles {
            h.kill().await;
        }

        if let Some(codex) = self.codex_client.lock().await.take() {
            codex.kill().await;
        }

        let acp_handles: Vec<AcpClient> = {
            let mut guard = self.acp_clients.lock().await;
            guard.drain().map(|(_, c)| c).collect()
        };
        for c in acp_handles {
            c.kill().await;
        }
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
        if !seen.insert(provider) {
            return Err("Duplicate agent provider".into());
        }
        if provider == AgentProviderId::CustomAcp {
            if let Some(program) = config.custom_command.as_mut() {
                *program = approve_probe_command(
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

type ApprovedCommands = HashSet<(String, Vec<String>)>;

fn has_command_approval(
    approved: &ApprovedCommands,
    identity: &(String, Vec<String>),
    in_project: bool,
) -> bool {
    !in_project && approved.contains(identity)
}

async fn approve_probe_command(
    app: &AppHandle,
    state: &AgentManagerState,
    program: &str,
    args: &[String],
) -> Result<String, String> {
    let binary = find_cli_binary(&[], Some(program))
        .await
        .ok_or("Custom agent executable not found")?;
    let binary = dunce::canonicalize(binary).map_err(|e| e.to_string())?;
    let program = binary
        .to_str()
        .ok_or("The agent executable path must be valid Unicode")?;
    let identity = (program.to_owned(), args.to_vec());
    let project = app.state::<std::sync::Mutex<super::fs::ProjectState>>();
    let project = super::fs::open_project_path(&project).ok();
    let config_dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    let worktree_storage = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("agent_threads");
    let in_project = project
        .as_ref()
        .is_some_and(|root| binary.starts_with(root))
        || binary.starts_with(worktree_storage);
    let persist_approval = !in_project
        && !project
            .as_ref()
            .is_some_and(|root| config_dir.starts_with(root));
    let _guard = state.custom_command_approval.lock().await;
    let path = config_dir.join("approved-agent-commands.json");
    let mut approved_commands: ApprovedCommands = if persist_approval {
        match tokio::fs::read(&path).await {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => HashSet::new(),
            Err(error) => return Err(error.to_string()),
        }
    } else {
        HashSet::new()
    };
    if has_command_approval(&approved_commands, &identity, !persist_approval) {
        return Ok(identity.0);
    }

    let args = serde_json::to_string(args).map_err(|e| e.to_string())?;
    let dialog = super::util::approval_dialog(
        app,
        "Allow OrchestraTeX to run this custom agent?",
        &[&format!("{program:?}"), &format!("Arguments: {args}")],
    )?
    .title("Run custom agent")
    .buttons(MessageDialogButtons::YesNo);
    let approved = tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .map_err(|e| e.to_string())?;
    if !approved {
        return Err("Custom agent execution was declined".into());
    }
    if persist_approval {
        approved_commands.insert(identity.clone());
        let bytes = serde_json::to_vec(&approved_commands).map_err(|e| e.to_string())?;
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
    Ok(identity.0)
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
    for provider in [
        AgentProviderId::Claude,
        AgentProviderId::Codex,
        AgentProviderId::Antigravity,
        AgentProviderId::CustomAcp,
    ] {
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
    let custom_acp_cfg = find_custom_config(&configs, AgentProviderId::CustomAcp);

    let cached_claude = state.claude_rate_limits(app).await;

    let (claude_st, codex_st, agy_st, custom_st) = tokio::join!(
        probe_claude(claude_custom, cached_claude),
        probe_codex(
            app.clone(),
            store.clone(),
            state.rate_limit_cache.clone(),
            state.codex_client.clone(),
            codex_custom,
        ),
        probe_acp(AgentProviderId::Antigravity, agy_cfg),
        probe_acp(AgentProviderId::CustomAcp, custom_acp_cfg),
    );

    let mut list = vec![claude_st, codex_st, agy_st];
    if custom_acp_configured {
        let mut custom_st = custom_st;
        if custom_acp_cfg.is_some_and(|config| config.custom_command.is_none()) {
            custom_st.auth_error = Some("Custom ACP executable was not found".to_string());
        }
        list.push(custom_st);
    }

    Ok(list)
}

#[tauri::command]
pub async fn agent_refresh_rate_limits(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    provider_id: AgentProviderId,
) -> Result<Option<RateLimitsSnapshot>, String> {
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
    if !tokio::task::spawn_blocking(move || dialog.blocking_show())
        .await
        .map_err(|e| e.to_string())?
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
) -> Result<AgentThread, String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    if runtime_mode == Some(RuntimeMode::FullAccess) {
        confirm_full_access(&app, &project_path).await?;
    }
    let store = state.get_store(&app).await?;
    let thread = store
        .create_thread(
            project_path,
            provider_id,
            model,
            reasoning_effort,
            interaction_mode.unwrap_or_default(),
            runtime_mode.unwrap_or_default(),
            title,
        )
        .await?;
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
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _policy = state.orchestration.policy.lock().await;
    let _thread_guard =
        worktree::acquire_thread_lock(&state.worktree_locks, &project_path, &thread_id).await;
    let store = state.get_store(&app).await?;
    let existing = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    if runtime_mode.is_some() || interaction_mode.is_some() {
        let mut next = existing.summary.clone();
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
            AgentProviderId::Antigravity | AgentProviderId::CustomAcp
        )
        && runtime_mode
            .map(|rm| rm != existing.summary.runtime_mode)
            .unwrap_or(false);

    if is_turn_active && (provider_changed || claude_startup_change || acp_runtime_changed) {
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
                }
            }
            if let Some(enabled) = allow_agent_delegation {
                t.summary.allow_agent_delegation = enabled;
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

    if provider_changed {
        state
            .orchestration
            .mcp
            .revoke(&project_path, &thread_id)
            .await;
        if let Some(handle) = state.claude_sessions.lock().await.remove(&thread_id) {
            handle.kill().await;
        }
        let acp_keys: Vec<String> = state
            .acp_clients
            .lock()
            .await
            .keys()
            .filter(|k| k.ends_with(&format!(":{}", thread_id)))
            .cloned()
            .collect();
        for k in acp_keys {
            if let Some(c) = state.acp_clients.lock().await.remove(&k) {
                c.kill().await;
            }
        }
    } else if matches!(
        updated.summary.provider_id,
        AgentProviderId::Antigravity | AgentProviderId::CustomAcp
    ) && runtime_mode.is_some()
        && existing.summary.runtime_mode != updated.summary.runtime_mode
    {
        // ACP permission flags (e.g. --dangerously-skip-permissions) are CLI spawn flags
        let key = format!("{:?}:{}", updated.summary.provider_id, thread_id);
        if let Some(c) = state.acp_clients.lock().await.remove(&key) {
            c.kill().await;
        }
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
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _turn_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id).await;
    let _policy = state.orchestration.policy.lock().await;
    state
        .orchestration
        .mcp
        .revoke(&project_path, &thread_id)
        .await;
    orchestration::clear_queue(&state, &project_path, &thread_id).await;
    if let Some(turn) = state.active_review_turn(&project_path, &thread_id).await {
        turn.finish(&app, false, None).await;
    }
    if let Some(handle) = state.claude_sessions.lock().await.remove(&thread_id) {
        handle.kill().await;
    }
    let acp_keys: Vec<String> = state
        .acp_clients
        .lock()
        .await
        .keys()
        .filter(|k| k.ends_with(&format!(":{}", thread_id)))
        .cloned()
        .collect();
    for k in acp_keys {
        if let Some(c) = state.acp_clients.lock().await.remove(&k) {
            c.kill().await;
        }
    }
    let store = state.get_store(&app).await?;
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
            allow_agent_delegation: source.summary.allow_agent_delegation,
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
            forked.summary.provider_session_id = client
                .fork_thread(&app, src_sid, &forked.summary)
                .await
                .ok();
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
    let id = format!("turn-{user_msg_id}-{phase}");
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
    if !crate::commands::checkpoints::checkpoint_exists(dir, &id).await {
        let _ = crate::commands::checkpoints::create_checkpoint(
            dir.to_string(),
            Some(id),
            Some(message),
        )
        .await;
    }
}

const MAX_ATTACHMENT_SIZE: usize = 20 * 1024 * 1024;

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

async fn resolve_attachments(
    project: &std::sync::Mutex<super::fs::ProjectState>,
    project_path: &str,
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
        attachments
            .into_iter()
            .map(|mut attachment| {
                if let Some(path) = attachment.file_path.take() {
                    let bytes = super::fs::read_project_attachment(
                        &project,
                        std::path::Path::new(&path),
                        MAX_ATTACHMENT_SIZE as u64,
                    )?;
                    attachment.data_url = Some(format!(
                        "data:{};base64,{}",
                        attachment.mime,
                        binary::encode_base64(&bytes)
                    ));
                } else {
                    let data = attachment
                        .data_url
                        .as_deref()
                        .ok_or("Attachment missing data")?;
                    // Bound the encoded input before allocating the decoded payload.
                    if data.len() > ((MAX_ATTACHMENT_SIZE + 2) / 3) * 4 + 1024 {
                        return Err("Attachment exceeds 20 MB".into());
                    }
                    let (_, bytes) = binary::decode_data_url(data)?;
                    if bytes.len() > MAX_ATTACHMENT_SIZE {
                        return Err("Attachment exceeds 20 MB".into());
                    }
                }
                Ok(attachment)
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())?
}

fn normalize_optional_text(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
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
) -> Result<(), String> {
    dispatch_message(
        app,
        state,
        project_path,
        thread_id,
        content,
        attachments,
        review_message_id,
        display_text,
        display_label,
        None,
    )
    .await
}

pub(super) const THREAD_BUSY: &str = "This thread already has a turn in progress";

async fn dispatch_queued_child(
    app: &AppHandle,
    scope: &orchestration::SessionScope,
    thread_id: &str,
    queue_id: &str,
    content: String,
) -> Result<(), String> {
    dispatch_message(
        app.clone(),
        app.state(),
        scope.project.clone(),
        thread_id.to_string(),
        content,
        None,
        None,
        None,
        Some("Parent agent".into()),
        Some((scope, queue_id)),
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
    queued: Option<(&orchestration::SessionScope, &str)>,
) -> Result<(), String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _turn_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id).await;
    dispatch_message_in_thread(
        app,
        state,
        project_path,
        thread_id,
        content,
        attachments,
        review_message_id,
        display_text,
        display_label,
        queued,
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
    queued: Option<(&orchestration::SessionScope, &str)>,
) -> Result<(), String> {
    super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let atts =
        resolve_attachments(&app.state(), &project_path, attachments.unwrap_or_default()).await?;
    let configs = load_provider_settings(&app).await?;
    let display_text = normalize_optional_text(display_text);
    let display_label = normalize_optional_text(display_label);

    let mut user_parts: Vec<AgentPart> = Vec::new();
    for (idx, att) in atts.iter().enumerate() {
        if let Some(ref url) = att.data_url {
            user_parts.push(AgentPart::Image {
                id: format!("img_{}", idx),
                url: url.clone(),
                mime: att.mime.clone(),
                filename: Some(att.filename.clone()),
            });
        }
    }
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
    let thread = {
        let _policy = state.orchestration.policy.lock().await;
        let _restore_guard = super::checkpoints::RESTORE_GATE.lock().await;
        let _wt_guard =
            worktree::acquire_thread_lock(&state.worktree_locks, &project_path, &thread_id).await;
        let current = store
            .get_thread(&project_path, &thread_id)
            .await?
            .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;
        if orchestration::is_active(&current.summary.status) {
            return Err(THREAD_BUSY.to_string());
        }
        if let Some((scope, id)) = queued {
            orchestration::validate_queued(&app, &store, scope, &thread_id, id).await?;
        }
        orchestration::validate_dispatch(&store, &current.summary).await?;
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

    capture_turn_checkpoint(&thread.summary, &user_msg_id, "before").await;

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
                    let custom_bin = approved_custom_binary(&app, &state, custom_bin).await?;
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
                let custom_bin = approved_custom_binary(&app, &state, custom_bin).await?;
                let bin = find_cli_binary(&["codex"], custom_bin.as_deref())
                    .await
                    .ok_or_else(|| "Codex CLI ('codex') not found.".to_string())?;
                let client = ensure_codex_client(
                    app.clone(),
                    store.clone(),
                    state.rate_limit_cache.clone(),
                    state.codex_client.clone(),
                    &bin,
                )
                .await?;
                super::fs::require_open_project(&app.state(), &project_path)?;
                store.workspace_root(&project_path, &thread.summary)?;
                client
                    .start_turn(&app, &store, &thread, &content, &atts, review_turn.clone())
                    .await
            }
            AgentProviderId::Antigravity | AgentProviderId::CustomAcp => {
                let client =
                    ensure_acp_client_for_thread(&app, &state, &store, &thread, &configs).await?;
                super::fs::require_open_project(&app.state(), &project_path)?;
                store.workspace_root(&project_path, &thread.summary)?;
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
    let key = format!("{:?}:{}", thread.summary.provider_id, thread.summary.id);
    if let Some(existing) = state.acp_clients.lock().await.get(&key).cloned() {
        return Ok(existing);
    }

    let cfg = find_custom_config(configs, thread.summary.provider_id);
    let (bin_path, args) = match thread.summary.provider_id {
        AgentProviderId::Antigravity => {
            let custom_bin = cfg.and_then(|c| c.binary_path.as_deref());
            let custom_bin = approved_custom_binary(app, state, custom_bin).await?;
            let bin = find_cli_binary(&["agy"], custom_bin.as_deref())
                .await
                .ok_or_else(|| "Antigravity CLI ('agy') not found.".to_string())?;
            let mut args = vec!["acp".to_string(), "--stdio".to_string()];
            if thread.summary.runtime_mode == RuntimeMode::FullAccess {
                args.push("--dangerously-skip-permissions".to_string());
            }
            (bin, args)
        }
        AgentProviderId::CustomAcp => {
            let cmd = cfg
                .and_then(|c| c.custom_command.as_deref())
                .ok_or_else(|| "Custom ACP command is not configured.".to_string())?;
            let args = cfg.and_then(|c| c.custom_args.clone()).unwrap_or_default();
            let bin = approve_probe_command(app, state, cmd, &args).await?;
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
    let atts =
        resolve_attachments(&app.state(), &project_path, attachments.unwrap_or_default()).await?;
    let display_text = normalize_optional_text(display_text);
    let display_label = normalize_optional_text(display_label);

    if thread.summary.provider_id == AgentProviderId::Codex {
        let client = state
            .codex_client
            .lock()
            .await
            .clone()
            .ok_or("No active Codex connection")?;
        client.steer_turn(&app, &thread, &content, &atts).await?;

        let user_msg = AgentMessage {
            id: uuid::Uuid::new_v4().to_string(),
            role: "user".to_string(),
            created_at: now_millis(),
            completed_at: Some(now_millis()),
            provider_id: None,
            model: None,
            parts: vec![AgentPart::Text {
                id: uuid::Uuid::new_v4().to_string(),
                text: content.clone(),
            }],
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
    interrupt_thread(&app, &state, &store, &thread).await?;
    let display_label = display_label.map(|label| {
        if label == "Steer" {
            "Steered turn".into()
        } else {
            label
        }
    });
    dispatch_message_in_thread(
        app,
        state,
        project_path,
        thread_id,
        content,
        Some(atts),
        None,
        display_text,
        display_label,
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
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let _turn_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &thread_id).await;
    let store = state.get_store(&app).await?;
    let thread = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;
    orchestration::cancel_queue(&app, &state, &store, &project_path, &thread_id).await;
    interrupt_thread(&app, &state, &store, &thread).await
}

async fn interrupt_thread(
    app: &AppHandle,
    state: &AgentManagerState,
    store: &ThreadStore,
    thread: &AgentThread,
) -> Result<(), String> {
    let project = &thread.summary.project_path;
    let id = &thread.summary.id;
    if !orchestration::is_active(&thread.summary.status) {
        return Ok(());
    }
    if let Some(turn) = state.active_review_turn(project, id).await {
        turn.finish(app, false, None).await;
    }

    let sent = match thread.summary.provider_id {
        AgentProviderId::Claude => {
            let handle = state.claude_sessions.lock().await.get(id).cloned();
            if let Some(handle) = handle {
                handle.interrupt().await?;
                true
            } else {
                false
            }
        }
        AgentProviderId::Codex => {
            let client = state.codex_client.lock().await.clone();
            if let Some(client) = client {
                client.interrupt_turn(thread).await?;
                true
            } else {
                false
            }
        }
        AgentProviderId::Antigravity | AgentProviderId::CustomAcp => {
            let key = format!("{:?}:{}", thread.summary.provider_id, id);
            let client = state.acp_clients.lock().await.get(&key).cloned();
            if let (Some(client), Some(session)) = (client, &thread.summary.provider_session_id) {
                client.cancel_session(session).await?;
                true
            } else {
                false
            }
        }
    };

    if sent {
        let settled = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let current = store.get_thread_summary(project, id).await?;
                if current.is_none_or(|t| !orchestration::is_active(&t.status)) {
                    return Ok::<_, String>(());
                }
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
            }
        })
        .await
        .map_err(|_| "Stop requested. The provider is still ending its turn.")?;
        settled?;
    }

    if let Some(updated) = store
        .mutate_thread(project, id, |t| {
            t.summary.status = "idle".into();
            t.summary.last_turn_cancelled = true;
            ThreadStore::set_pending_interaction(t, None);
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
    let configs = load_provider_settings(&app).await?;

    match thread.summary.provider_id {
        AgentProviderId::Claude => {
            let claude_handle = state.claude_sessions.lock().await.get(&thread_id).cloned();
            if let Some(handle) = claude_handle {
                handle.send_compact().await
            } else {
                agent_send_message(
                    app,
                    state,
                    project_path,
                    thread_id,
                    "/compact".to_string(),
                    None,
                    None,
                    None,
                    None,
                )
                .await
            }
        }
        AgentProviderId::Codex => {
            let Some(ref codex_tid) = thread.summary.provider_session_id else {
                return Err("No active Codex session to compact".to_string());
            };
            let custom_bin = find_custom_config(&configs, AgentProviderId::Codex)
                .and_then(|c| c.binary_path.as_deref());
            let custom_bin = approved_custom_binary(&app, &state, custom_bin).await?;
            let bin = find_cli_binary(&["codex"], custom_bin.as_deref())
                .await
                .ok_or_else(|| "Codex CLI not found".to_string())?;
            let client = ensure_codex_client(
                app,
                store,
                state.rate_limit_cache.clone(),
                state.codex_client.clone(),
                &bin,
            )
            .await?;
            client.compact_thread(codex_tid).await
        }
        AgentProviderId::Antigravity | AgentProviderId::CustomAcp => {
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

#[tauri::command]
pub async fn agent_respond_interaction(
    app: AppHandle,
    state: State<'_, AgentManagerState>,
    project_path: String,
    thread_id: String,
    interaction_id: String,
    response: InteractionResponse,
) -> Result<(), String> {
    let project_path = super::fs::require_open_project(&app.state(), &project_path)?;
    let store = state.get_store(&app).await?;
    let thread = store
        .get_thread(&project_path, &thread_id)
        .await?
        .ok_or_else(|| format!("Thread '{}' not found", thread_id))?;

    require_pending_interaction(&thread, &interaction_id)?;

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
                .codex_client
                .lock()
                .await
                .clone()
                .ok_or_else(|| "Codex app-server not active".to_string())?;
            client
                .respond_interaction(&project_path, &thread_id, &interaction_id, &response)
                .await?;
        }
        AgentProviderId::Antigravity | AgentProviderId::CustomAcp => {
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

    let _ = store
        .mutate_thread(&project_path, &thread_id, |t| {
            if require_pending_interaction(t, &interaction_id).is_ok() {
                ThreadStore::set_pending_interaction(t, None);
                t.summary.status = "running".to_string();
            }
        })
        .await;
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
pub async fn agent_shutdown_all(state: State<'_, AgentManagerState>) -> Result<(), String> {
    state.shutdown_all().await;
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

    #[test]
    fn custom_command_approval_requires_the_exact_arguments_and_an_external_binary() {
        let identity = ("/tools/agent".into(), vec!["--stdio".into()]);
        let saved = ApprovedCommands::from([identity.clone()]);
        let serialized = serde_json::to_vec(&saved).unwrap();
        let restored = serde_json::from_slice(&serialized).unwrap();
        assert!(has_command_approval(&restored, &identity, false));
        assert!(!has_command_approval(&restored, &identity, true));
        assert!(!has_command_approval(
            &restored,
            &(identity.0, vec![]),
            false
        ));
        assert!(!has_command_approval(
            &restored,
            &("/other/agent".into(), identity.1),
            false
        ));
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
    async fn rejects_too_many_attachments() {
        let attachment = AttachmentInput {
            data_url: Some("data:text/plain;base64,YQ==".into()),
            file_path: None,
            mime: "text/plain".into(),
            filename: "a.txt".into(),
        };
        assert!(
            resolve_attachments(&Default::default(), ".", vec![attachment; 11])
                .await
                .is_err()
        );
    }
}
