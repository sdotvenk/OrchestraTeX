use super::binary::{find_cli_binary, persist_attachment_to_disk, spawn_cli_command};
use super::store::ThreadStore;
use super::types::{
    now_millis, AgentMessage, AgentPart, AgentProviderId, AgentStreamEvent, AgentThread,
    AttachmentInput, InteractionMode, InteractionResponse, ModelInfo, PendingInteraction,
    PermissionOption, PlanTaskItem, ProviderCustomConfig, ProviderStatus, RuntimeMode,
    SlashCommandInfo, ThreadLineageKind, ThreadSummary, TokenUsageSnapshot,
};
use crate::commands::fs::{
    canonical_path_in_project, read_bounded_project_file, write_project_file, PROJECT_WRITES,
};
use crate::commands::util::approval_dialog;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogKind, MessageDialogResult};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Child;
use tokio::sync::{mpsc, oneshot, watch, Mutex};
use tokio::time::{timeout, Duration};

const MAX_ACP_TERMINAL_OUTPUT_BYTES: usize = 512 * 1024;
const ALLOW_ACP_TERMINAL: &str = "Allow once";

struct AcpTerminalProcess {
    output: Arc<Mutex<String>>,
    truncated: Arc<Mutex<bool>>,
    exit_rx: watch::Receiver<Option<i32>>,
    kill_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

#[derive(Debug, Clone)]
struct PendingAcpPermission {
    rpc_id: Value,
    #[allow(dead_code)]
    local_thread_id: String,
    #[allow(dead_code)]
    project_path: String,
    options: Vec<PermissionOption>,
}

type PendingRpcMap = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

#[derive(Clone)]
pub struct AcpClient {
    pub provider_id: AgentProviderId,
    stdin_tx: mpsc::UnboundedSender<String>,
    next_id: Arc<AtomicU64>,
    pending_rpc: PendingRpcMap,
    child: Arc<Mutex<Option<Child>>>,
    terminals: Arc<Mutex<HashMap<String, AcpTerminalProcess>>>,
    session_to_local: Arc<Mutex<HashMap<String, String>>>,
    active_turns: Arc<Mutex<HashMap<String, AcpActiveTurn>>>,
    pending_permissions: Arc<Mutex<HashMap<String, PendingAcpPermission>>>,
    session_models: Arc<Mutex<HashMap<String, Vec<ModelInfo>>>>,
    session_modes: Arc<Mutex<HashMap<String, Vec<String>>>>,
    session_model_config_id: Arc<Mutex<HashMap<String, String>>>,
    session_effort_config_id: Arc<Mutex<HashMap<String, String>>>,
    mcp_http_supported: bool,
    pub(super) delegation_enabled: bool,
    reader: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    prompt_task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
}

#[derive(Debug, Clone)]
struct AcpActiveTurn {
    #[allow(dead_code)]
    local_thread_id: String,
    project_path: String,
    workspace_path: String,
    message_id: String,
    interaction_mode: InteractionMode,
    runtime_mode: RuntimeMode,
    text_part_id: Option<String>,
    reasoning_part_id: Option<String>,
    text_redactor: super::orchestration_mcp::StreamRedactor,
    reasoning_redactor: super::orchestration_mcp::StreamRedactor,
}

impl AcpClient {
    pub async fn spawn(
        app: AppHandle,
        store: Arc<ThreadStore>,
        binary_path: &str,
        extra_args: &[String],
        thread: &ThreadSummary,
    ) -> Result<Self, String> {
        let provider_id = thread.provider_id;
        provider_id.require_enabled()?;
        let cwd = thread.effective_workspace_path();
        let mut cmd = spawn_cli_command(binary_path, extra_args, cwd).await;
        super::orchestration_mcp::bypass_proxy(&mut cmd);
        super::binary::isolate_process_group(&mut cmd);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn ACP agent '{}': {}", binary_path, e))?;

        let mut stdin = child.stdin.take().ok_or("Missing ACP stdin")?;
        let stdout = child.stdout.take().ok_or("Missing ACP stdout")?;
        let stderr = child.stderr.take();

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        let pending_rpc = Arc::new(Mutex::new(HashMap::<
            u64,
            oneshot::Sender<Result<Value, String>>,
        >::new()));
        let child_arc = Arc::new(Mutex::new(Some(child)));
        let session_to_local = Arc::new(Mutex::new(HashMap::<String, String>::new()));
        let active_turns = Arc::new(Mutex::new(HashMap::<String, AcpActiveTurn>::new()));
        let pending_permissions =
            Arc::new(Mutex::new(HashMap::<String, PendingAcpPermission>::new()));
        let terminals = Arc::new(Mutex::new(HashMap::<String, AcpTerminalProcess>::new()));

        let mut client = Self {
            provider_id,
            stdin_tx: stdin_tx.clone(),
            next_id: Arc::new(AtomicU64::new(1)),
            pending_rpc: pending_rpc.clone(),
            child: child_arc.clone(),
            terminals: terminals.clone(),
            session_to_local: session_to_local.clone(),
            active_turns: active_turns.clone(),
            pending_permissions: pending_permissions.clone(),
            session_models: Arc::new(Mutex::new(HashMap::new())),
            session_modes: Arc::new(Mutex::new(HashMap::new())),
            session_model_config_id: Arc::new(Mutex::new(HashMap::new())),
            session_effort_config_id: Arc::new(Mutex::new(HashMap::new())),
            mcp_http_supported: false,
            delegation_enabled: thread.allow_agent_delegation,
            reader: Default::default(),
            prompt_task: Default::default(),
        };

        if let Some(stderr) = stderr {
            let app_err = app.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let _ = app_err.emit_to(
                        "main",
                        "agent-event",
                        AgentStreamEvent::ProviderLog {
                            provider_id,
                            thread_id: None,
                            stream: "stderr".to_string(),
                            message: super::orchestration_mcp::redact(&line),
                        },
                    );
                }
            });
        }

        // Stdout JSON-RPC reader
        let app_out = app.clone();
        let store_out = store.clone();
        let thread_id = thread.id.clone();
        let thread_project = thread.project_path.clone();
        let thread_worktree = thread.workspace_path.clone();
        let cwd_root = cwd.to_string();
        let reader = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(mut msg) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                super::orchestration_mcp::redact_values(&mut msg);

                let has_method = msg.get("method").and_then(|v| v.as_str()).is_some();
                let has_id = msg.get("id").is_some() && !msg.get("id").unwrap().is_null();

                if !has_method && has_id {
                    if let Some(id_num) = msg.get("id").and_then(|v| v.as_u64()) {
                        if let Some(tx) = pending_rpc.lock().await.remove(&id_num) {
                            if let Some(err) = msg.get("error") {
                                let err_msg = err
                                    .get("message")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("ACP error")
                                    .to_string();
                                let code = err.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
                                let _ = tx.send(Err(format!("{} (code {})", err_msg, code)));
                            } else {
                                let _ =
                                    tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                            }
                        }
                    }
                    continue;
                }

                if has_method && !has_id {
                    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    if method == "session/update" {
                        handle_acp_session_update(
                            &app_out,
                            &store_out,
                            provider_id,
                            &session_to_local,
                            &active_turns,
                            &params,
                        )
                        .await;
                    }
                    continue;
                }

                if has_method && has_id {
                    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let rpc_id = msg.get("id").cloned().unwrap_or(Value::Null);
                    let params = msg.get("params").cloned().unwrap_or(Value::Null);
                    handle_acp_agent_request(
                        &app_out,
                        &store_out,
                        &stdin_tx,
                        &cwd_root,
                        &thread_id,
                        &thread_project,
                        thread_worktree.as_deref(),
                        &active_turns,
                        &session_to_local,
                        &pending_permissions,
                        &terminals,
                        method,
                        rpc_id,
                        &params,
                    )
                    .await;
                }
            }

            // Process exited - fail pending RPCs
            let mut guard = pending_rpc.lock().await;
            for (_, tx) in guard.drain() {
                let _ = tx.send(Err("ACP agent process exited".to_string()));
            }
        });

        *client.reader.lock().await = Some(reader);

        // Handshake
        let init_res = client
            .rpc_call(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": { "readTextFile": true, "writeTextFile": thread.interaction_mode != InteractionMode::Plan },
                        "terminal": thread.interaction_mode != InteractionMode::Plan
                    },
                    "clientInfo": {
                        "name": "orchestratex",
                        "version": "0.1.3"
                    }
                }),
            )
            .await;
        let init_res = match init_res {
            Ok(response) => response,
            Err(error) => {
                client.kill().await;
                return Err(error);
            }
        };
        client.mcp_http_supported = init_res
            .pointer("/agentCapabilities/mcpCapabilities/http")
            .and_then(Value::as_bool)
            == Some(true);
        Ok(client)
    }

    pub async fn rpc_call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending_rpc.lock().await.insert(id, tx);

        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let line = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        if self.stdin_tx.send(line).is_err() {
            self.pending_rpc.lock().await.remove(&id);
            return Err("ACP stdin channel closed".to_string());
        }

        timeout(Duration::from_secs(300), rx)
            .await
            .map_err(|_| format!("ACP request '{}' timed out", method))?
            .map_err(|_| "ACP response channel dropped".to_string())?
    }

    pub async fn ensure_session(
        &self,
        store: &ThreadStore,
        app: &AppHandle,
        thread: &AgentThread,
    ) -> Result<String, String> {
        if let Some(existing_sid) = &thread.summary.provider_session_id {
            if self
                .session_to_local
                .lock()
                .await
                .contains_key(existing_sid)
            {
                return Ok(existing_sid.clone());
            }
        }
        let registration = if self.mcp_http_supported && self.delegation_enabled {
            app.state::<super::AgentManagerState>()
                .orchestration
                .mcp
                .register(app, &thread.summary)
                .await?
        } else {
            None
        };
        super::orchestration::update_support(app, store, &thread.summary, registration.is_some())
            .await;
        let mcp_servers =
            registration.map_or_else(|| json!([]), |registration| registration.acp_servers());
        if let Some(ref existing_sid) = thread.summary.provider_session_id {
            self.session_to_local
                .lock()
                .await
                .insert(existing_sid.clone(), thread.summary.id.clone());
            if let Ok(load_res) = self
                .rpc_call(
                    "session/load",
                    json!({
                        "sessionId": existing_sid,
                        "cwd": thread.summary.effective_workspace_path(),
                        "mcpServers": mcp_servers,
                    }),
                )
                .await
            {
                self.capture_session_metadata(existing_sid, &load_res).await;
                return Ok(existing_sid.clone());
            }
        }

        let res = self
            .rpc_call(
                "session/new",
                json!({
                    "cwd": thread.summary.effective_workspace_path(),
                    "mcpServers": mcp_servers,
                }),
            )
            .await?;

        let sid = res
            .get("sessionId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "ACP session/new missing sessionId".to_string())?
            .to_string();

        self.session_to_local
            .lock()
            .await
            .insert(sid.clone(), thread.summary.id.clone());

        self.capture_session_metadata(&sid, &res).await;

        if let Ok(Some(updated)) = store
            .mutate_thread(&thread.summary.project_path, &thread.summary.id, |t| {
                t.summary.provider_session_id = Some(sid.clone());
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

        Ok(sid)
    }

    async fn capture_session_metadata(&self, session_id: &str, res: &Value) {
        if let Some(modes_arr) = res
            .get("modes")
            .and_then(|m| m.get("availableModes"))
            .and_then(|a| a.as_array())
        {
            let mode_ids: Vec<String> = modes_arr
                .iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .collect();
            self.session_modes
                .lock()
                .await
                .insert(session_id.to_string(), mode_ids);
        }

        let mut models = Vec::new();
        if let Some(models_arr) = res
            .get("models")
            .and_then(|m| m.get("availableModels"))
            .and_then(|a| a.as_array())
        {
            for m in models_arr {
                if let Some(id) = m.get("modelId").and_then(|v| v.as_str()) {
                    models.push(ModelInfo {
                        id: id.to_string(),
                        name: m
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(id)
                            .to_string(),
                        description: m
                            .get("description")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string()),
                        supports_effort: false,
                        supported_effort_levels: Vec::new(),
                        default_effort: None,
                        supports_fast_mode: false,
                        is_default: res
                            .get("models")
                            .and_then(|mm| mm.get("currentModelId"))
                            .and_then(|v| v.as_str())
                            == Some(id),
                        context_window: None,
                    });
                }
            }
        }

        if let Some(opts) = res.get("configOptions").and_then(|v| v.as_array()) {
            for opt in opts {
                let cid = opt.get("id").and_then(|v| v.as_str()).unwrap_or("");
                let cat = opt.get("category").and_then(|v| v.as_str()).unwrap_or("");
                if cat == "model" || cid.to_ascii_lowercase().contains("model") {
                    self.session_model_config_id
                        .lock()
                        .await
                        .insert(session_id.to_string(), cid.to_string());
                    if models.is_empty() {
                        if let Some(choices) = opt.get("options").and_then(|v| v.as_array()) {
                            let current_val = opt.get("currentValue").and_then(|v| v.as_str());
                            for c in choices {
                                if let Some(val) = c.get("value").and_then(|v| v.as_str()) {
                                    models.push(ModelInfo {
                                        id: val.to_string(),
                                        name: c
                                            .get("name")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or(val)
                                            .to_string(),
                                        description: c
                                            .get("description")
                                            .and_then(|v| v.as_str())
                                            .map(|s| s.to_string()),
                                        supports_effort: false,
                                        supported_effort_levels: Vec::new(),
                                        default_effort: None,
                                        supports_fast_mode: false,
                                        is_default: current_val == Some(val),
                                        context_window: None,
                                    });
                                }
                            }
                        }
                    }
                } else if cat == "thought_level" || cid.to_ascii_lowercase().contains("effort") {
                    self.session_effort_config_id
                        .lock()
                        .await
                        .insert(session_id.to_string(), cid.to_string());
                }
            }
        }

        if !models.is_empty() {
            self.session_models
                .lock()
                .await
                .insert(session_id.to_string(), models);
        }
    }

    pub(super) async fn start_prompt(
        &self,
        app: AppHandle,
        store: Arc<ThreadStore>,
        thread: &AgentThread,
        text: &str,
        attachments: &[AttachmentInput],
        review_turn: Option<super::ReviewTurn>,
    ) -> Result<(), String> {
        let session_id = self.ensure_session(&store, &app, thread).await?;

        let mut applied_plan = false;
        // Apply mode/model/effort if supported
        if let Some(available_modes) = self.session_modes.lock().await.get(&session_id).cloned() {
            let desired = select_acp_mode(
                &available_modes,
                thread.summary.interaction_mode,
                thread.summary.runtime_mode,
            );
            if let Some(mode_id) = desired {
                let result = self
                    .rpc_call(
                        "session/set_mode",
                        json!({ "sessionId": session_id, "modeId": mode_id }),
                    )
                    .await;
                applied_plan = result.is_ok();
            }
        }

        if thread.summary.lineage_kind == Some(ThreadLineageKind::Delegate)
            && thread.summary.interaction_mode == InteractionMode::Plan
            && !applied_plan
        {
            return Err("This ACP provider cannot run a delegated turn in Plan mode.".into());
        }

        if let Some(ref model) = thread
            .summary
            .model
            .as_ref()
            .filter(|model| model.as_str() != PROVIDER_DEFAULT_MODEL)
        {
            if let Some(cfg_id) = self
                .session_model_config_id
                .lock()
                .await
                .get(&session_id)
                .cloned()
            {
                let _ = self
                    .rpc_call(
                        "session/set_config_option",
                        json!({ "sessionId": session_id, "configId": cfg_id, "value": model }),
                    )
                    .await;
            } else {
                let has_session_model = self
                    .session_models
                    .lock()
                    .await
                    .get(&session_id)
                    .map(|ms| ms.iter().any(|m| m.id == **model))
                    .unwrap_or(false);
                if has_session_model {
                    let _ = self
                        .rpc_call(
                            "session/set_model",
                            json!({ "sessionId": session_id, "modelId": model }),
                        )
                        .await;
                }
            }
        }
        if let Some(ref effort) = thread.summary.reasoning_effort {
            if let Some(cfg_id) = self
                .session_effort_config_id
                .lock()
                .await
                .get(&session_id)
                .cloned()
            {
                let _ = self
                    .rpc_call(
                        "session/set_config_option",
                        json!({ "sessionId": session_id, "configId": cfg_id, "value": effort }),
                    )
                    .await;
            }
        }

        // Build prompt content blocks
        let mut prompt_blocks: Vec<Value> = Vec::new();
        for att in attachments {
            if let Ok((_path, mime, bytes)) = persist_attachment_to_disk(&app, att).await {
                let b64 = super::binary::encode_base64(&bytes);
                prompt_blocks.push(json!({
                    "type": "image",
                    "data": b64,
                    "mimeType": mime,
                }));
            }
        }
        if !text.trim().is_empty() || prompt_blocks.is_empty() {
            prompt_blocks.push(json!({
                "type": "text",
                "text": text,
            }));
        }

        // Create assistant placeholder message
        let msg_id = uuid::Uuid::new_v4().to_string();
        let assistant_msg = AgentMessage {
            id: msg_id.clone(),
            role: "assistant".to_string(),
            created_at: now_millis(),
            completed_at: None,
            provider_id: Some(self.provider_id),
            model: thread.summary.model.clone(),
            parts: Vec::new(),
            changed_files: Vec::new(),
            error: None,
            display_text: None,
            display_label: None,
        };
        let _ = store
            .mutate_thread(&thread.summary.project_path, &thread.summary.id, |t| {
                ThreadStore::append_message_to_thread(t, assistant_msg.clone());
                t.summary.status = "running".to_string();
            })
            .await;
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::MessageAdded {
                thread_id: thread.summary.id.clone(),
                message: assistant_msg,
            },
        );

        self.active_turns.lock().await.insert(
            session_id.clone(),
            AcpActiveTurn {
                local_thread_id: thread.summary.id.clone(),
                project_path: thread.summary.project_path.clone(),
                workspace_path: thread.summary.effective_workspace_path().to_string(),
                message_id: msg_id.clone(),
                interaction_mode: thread.summary.interaction_mode,
                runtime_mode: thread.summary.runtime_mode,
                text_part_id: None,
                reasoning_part_id: None,
                text_redactor: Default::default(),
                reasoning_redactor: Default::default(),
            },
        );

        let client_clone = self.clone();
        let local_tid = thread.summary.id.clone();
        let project_path = thread.summary.project_path.clone();
        let prompt_task = tokio::spawn(async move {
            let result = client_clone
                .rpc_call(
                    "session/prompt",
                    json!({
                        "sessionId": session_id,
                        "prompt": prompt_blocks,
                    }),
                )
                .await;

            let mut active = client_clone.active_turns.lock().await;
            if !active
                .get(&session_id)
                .is_some_and(|turn| turn.message_id == msg_id)
            {
                return;
            }
            let Some(mut turn) = active.remove(&session_id) else {
                return;
            };
            drop(active);
            for (part_id, part_type, tail) in [
                (turn.text_part_id, "text", turn.text_redactor.finish()),
                (
                    turn.reasoning_part_id,
                    "reasoning",
                    turn.reasoning_redactor.finish(),
                ),
            ] {
                let Some(part_id) = part_id.filter(|_| !tail.is_empty()) else {
                    continue;
                };
                let _ = store
                    .mutate_thread_memory(&project_path, &local_tid, |thread| {
                        ThreadStore::append_delta_in_thread(
                            thread, &msg_id, &part_id, part_type, &tail,
                        );
                    })
                    .await;
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::PartDelta {
                        thread_id: local_tid.clone(),
                        message_id: msg_id.clone(),
                        part_id,
                        part_type: part_type.into(),
                        delta: tail,
                    },
                );
            }

            let succeeded = result
                .as_ref()
                .ok()
                .and_then(|reply| reply.get("stopReason"))
                .and_then(Value::as_str)
                == Some("end_turn");

            let err_msg = result.err();
            let final_status = if err_msg.is_some() { "error" } else { "idle" };

            let completed_thread = store
                .mutate_thread(&project_path, &local_tid, |t| {
                    t.summary.status = final_status.to_string();
                    ThreadStore::set_pending_interaction(t, None);
                    if let Some(m) = t.messages.iter_mut().find(|m| m.id == msg_id) {
                        m.completed_at = Some(now_millis());
                        if let Some(ref em) = err_msg {
                            m.error = Some(em.clone());
                        }
                    }
                })
                .await
                .ok()
                .flatten();
            if let Some(turn) = review_turn {
                turn.finish_from_thread(&app, succeeded, completed_thread.as_ref(), Some(&msg_id))
                    .await;
            }

            let _ = app.emit_to(
                "main",
                "agent-event",
                AgentStreamEvent::TurnStatus {
                    thread_id: local_tid,
                    message_id: Some(msg_id),
                    status: final_status.to_string(),
                    error: err_msg,
                },
            );
        });

        *self.prompt_task.lock().await = Some(prompt_task);
        Ok(())
    }

    pub async fn respond_permission(
        &self,
        interaction_id: &str,
        response: &InteractionResponse,
    ) -> Result<(), String> {
        let pending = self
            .pending_permissions
            .lock()
            .await
            .remove(interaction_id)
            .ok_or_else(|| format!("Pending ACP permission '{}' not found", interaction_id))?;

        let outcome_payload = match response {
            InteractionResponse::ApprovalDecision {
                decision,
                option_id,
                ..
            } => {
                if let Some(explicit_id) = option_id {
                    json!({
                        "outcome": {
                            "outcome": "selected",
                            "optionId": explicit_id,
                        }
                    })
                } else {
                    let target_kind = match decision.as_str() {
                        "allow_once" => "allow_once",
                        "allow_session" => "allow_always",
                        _ => "reject_once",
                    };
                    if let Some(found) = pending
                        .options
                        .iter()
                        .find(|o| o.kind == target_kind)
                        .or_else(|| {
                            if decision != "deny" {
                                pending.options.first()
                            } else {
                                pending
                                    .options
                                    .iter()
                                    .find(|o| o.kind.starts_with("reject"))
                            }
                        })
                    {
                        json!({
                            "outcome": {
                                "outcome": "selected",
                                "optionId": found.id,
                            }
                        })
                    } else {
                        json!({
                            "outcome": {
                                "outcome": "cancelled"
                            }
                        })
                    }
                }
            }
            _ => json!({ "outcome": { "outcome": "cancelled" } }),
        };

        let resp = json!({
            "jsonrpc": "2.0",
            "id": pending.rpc_id,
            "result": outcome_payload,
        });
        let line = serde_json::to_string(&resp).map_err(|e| e.to_string())?;
        self.stdin_tx
            .send(line)
            .map_err(|_| "ACP stdin closed".to_string())
    }

    pub async fn kill(&self) {
        if let Some(reader) = self.reader.lock().await.take() {
            reader.abort();
            let _ = reader.await;
        }
        if let Some(prompt) = self.prompt_task.lock().await.take() {
            prompt.abort();
            let _ = prompt.await;
        }
        self.active_turns.lock().await.clear();
        self.pending_rpc.lock().await.clear();
        let terminals = std::mem::take(&mut *self.terminals.lock().await);
        for terminal in terminals.into_values() {
            terminal.stop().await;
        }
        if let Some(mut child) = self.child.lock().await.take() {
            super::binary::kill_process_tree(&mut child).await;
        }
    }
}

impl AcpTerminalProcess {
    async fn stop(mut self) {
        if let Some(tx) = self.kill_tx.lock().await.take() {
            let _ = tx.send(());
        }
        let _ = self.exit_rx.wait_for(|code| code.is_some()).await;
    }
}

pub(super) fn is_antigravity_path(value: &str) -> bool {
    value.split(['/', '\\']).any(|part| {
        let lower = part.to_ascii_lowercase();
        lower.contains("antigravity")
            || matches!(lower.as_str(), "agy" | "agy.exe" | "agy.cmd" | "agy.bat")
    })
}

fn select_acp_mode(
    modes: &[String],
    interaction: InteractionMode,
    runtime: RuntimeMode,
) -> Option<&str> {
    let preferred = match (interaction, runtime) {
        (InteractionMode::Plan, _) => &["plan"][..],
        (_, RuntimeMode::ApprovalRequired) => &["default", "ask", "code"][..],
        (_, RuntimeMode::AutoAcceptEdits) => &["accept-edits", "default", "code"][..],
        (_, RuntimeMode::FullAccess) => &["bypass-permissions", "default", "code"][..],
    };
    preferred.iter().find_map(|desired| {
        modes
            .iter()
            .find(|mode| mode.eq_ignore_ascii_case(desired))
            .map(String::as_str)
    })
}

fn host_approval(turn: Option<&AcpActiveTurn>, is_terminal: bool) -> Result<bool, &'static str> {
    let turn = turn.ok_or("ACP requests require an active turn for this session.")?;
    if turn.interaction_mode == InteractionMode::Plan {
        return Err("Plan mode does not allow file writes or terminal commands.");
    }
    Ok(is_terminal || turn.runtime_mode == RuntimeMode::ApprovalRequired)
}

pub async fn probe_acp(
    provider_id: AgentProviderId,
    custom_config: Option<&ProviderCustomConfig>,
    cwd: &str,
) -> ProviderStatus {
    let (names, default_args, login_cmd, display_name) = match provider_id {
        AgentProviderId::Antigravity => (
            vec!["agy"],
            vec!["acp".to_string(), "--stdio".to_string()],
            AgentProviderId::Antigravity.login_command().to_string(),
            AgentProviderId::Antigravity.display_name().to_string(),
        ),
        AgentProviderId::CustomAcp => {
            let cmd = custom_config
                .and_then(|c| c.custom_command.clone())
                .unwrap_or_default();
            let name = custom_config
                .and_then(|c| c.custom_name.clone())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "Custom ACP".to_string());
            let args = custom_config
                .and_then(|c| c.custom_args.clone())
                .unwrap_or_default();
            if cmd.trim().is_empty() {
                return ProviderStatus {
                    id: provider_id,
                    name,

                    transport: "acp".to_string(),
                    installed: false,
                    binary_path: None,
                    version: None,
                    authenticated: false,
                    auth_error: Some(
                        "Configure a Custom ACP command in Settings → Agents.".to_string(),
                    ),
                    login_command: String::new(),
                    account: None,
                    models: Vec::new(),
                    commands: Vec::new(),
                    rate_limits: None,
                    supports_steer: false,
                    supports_fork: false,
                    supports_compact: false,
                    supports_questions: false,
                };
            }
            (vec![], args, String::new(), name)
        }
        _ => match provider_id.acp_launch() {
            Some((names, args)) => (
                names.to_vec(),
                args.iter().map(|arg| arg.to_string()).collect(),
                provider_id.login_command().to_string(),
                provider_id.display_name().to_string(),
            ),
            None => (
                vec![],
                vec![],
                String::new(),
                provider_id.display_name().to_string(),
            ),
        },
    };

    let custom_bin = if provider_id == AgentProviderId::CustomAcp {
        custom_config.and_then(|c| c.custom_command.as_deref())
    } else {
        custom_config.and_then(|c| c.binary_path.as_deref())
    };
    let name_refs: Vec<&str> = names.to_vec();
    let bin_path = if provider_id.enabled() {
        find_cli_binary(&name_refs, custom_bin).await
    } else {
        None
    };
    let Some(bin_path) = bin_path else {
        return ProviderStatus {
            id: provider_id,
            name: display_name,

            transport: "acp".to_string(),
            installed: false,
            binary_path: None,
            version: None,
            authenticated: false,
            auth_error: Some(format!(
                "{} binary not found in PATH.",
                provider_id.display_name()
            )),
            login_command: login_cmd,
            account: None,
            models: Vec::new(),
            commands: Vec::new(),
            rate_limits: None,
            supports_steer: false,
            supports_fork: false,
            supports_compact: false,
            supports_questions: false,
        };
    };

    let mut version: Option<String> = None;
    let mut authenticated = true;
    let mut auth_error: Option<String> = None;
    let mut models: Vec<ModelInfo> = Vec::new();

    let version_arg = match provider_id {
        AgentProviderId::Antigravity | AgentProviderId::OpenCode => Some("--version"),
        AgentProviderId::Grok => Some("version"),
        _ => None,
    };
    if let Some(version_arg) = version_arg {
        version = timeout(Duration::from_secs(3), async {
            let out = spawn_cli_command(&bin_path, &[version_arg.to_string()], "")
                .await
                .kill_on_drop(true)
                .output()
                .await
                .ok()?;
            if out.status.success() {
                Some(
                    String::from_utf8_lossy(&out.stdout)
                        .lines()
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_string(),
                )
            } else {
                None
            }
        })
        .await
        .ok()
        .flatten();
    }

    // Quick ACP probe for init + session/list auth verification
    if let Ok((init_res, list_res)) = probe_acp_stdio(&bin_path, &default_args, cwd).await {
        if version.is_none() {
            version = init_res
                .get("agentInfo")
                .and_then(|a| a.get("version"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
        }
        if let Err(err_str) = list_res {
            let lower = err_str.to_ascii_lowercase();
            if lower.contains("auth") || lower.contains("-32000") {
                authenticated = false;
                auth_error = Some(if !login_cmd.is_empty() {
                    format!("Not signed in. Run `{}`.", login_cmd)
                } else {
                    err_str
                });
            }
        }
    }

    let lists_models = matches!(
        provider_id,
        AgentProviderId::Antigravity | AgentProviderId::Grok | AgentProviderId::OpenCode
    );
    if lists_models && authenticated {
        if let Ok(Ok(out)) = timeout(
            Duration::from_secs(if provider_id == AgentProviderId::Antigravity {
                4
            } else {
                8
            }),
            spawn_cli_command(&bin_path, &["models".to_string()], "")
                .await
                .kill_on_drop(true)
                .output(),
        )
        .await
        {
            let text = String::from_utf8_lossy(&out.stdout);
            models = parse_agy_models_output(&text);
        }
    }
    if models.is_empty() && provider_id.acp_launch().is_some() {
        // The agent picks its own model when it cannot list them; delegation still needs a target.
        models.push(provider_default_model());
    }

    // Antigravity only supports ACP for external clients; Google has warned that
    // calling its internal quota APIs can get an account flagged, so we report none.
    let rate_limits = None;

    ProviderStatus {
        id: provider_id,
        name: display_name,
        transport: "acp".to_string(),
        installed: true,
        binary_path: Some(bin_path),
        version,
        authenticated,
        auth_error,
        login_command: login_cmd,
        account: None,
        models,
        commands: Vec::new(),
        rate_limits,
        supports_steer: false,
        supports_fork: false,
        supports_compact: false,
        supports_questions: false,
    }
}

async fn probe_acp_stdio(
    bin_path: &str,
    args: &[String],
    cwd: &str,
) -> Result<(Value, Result<Value, String>), String> {
    let mut cmd = spawn_cli_command(bin_path, args, cwd).await;
    super::binary::isolate_process_group(&mut cmd);
    cmd.kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().ok_or("missing stdin")?;
    let stdout = child.stdout.take().ok_or("missing stdout")?;

    let init_req = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": { "fs": { "readTextFile": true, "writeTextFile": true }, "terminal": true },
            "clientInfo": { "name": "orchestratex", "version": "0.1.3" }
        }
    }))
    .map_err(|e| e.to_string())?;

    stdin
        .write_all(format!("{}\n", init_req).as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stdin.flush().await.map_err(|e| e.to_string())?;

    let mut reader = BufReader::new(stdout).lines();
    let mut init_res = Value::Null;
    let mut list_res: Result<Value, String> = Ok(Value::Null);

    let probe_res = timeout(Duration::from_secs(5), async {
        while let Ok(Some(line)) = reader.next_line().await {
            let Ok(val) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            match val.get("id").and_then(|v| v.as_i64()) {
                Some(1) => {
                    init_res = val.get("result").cloned().unwrap_or(Value::Null);
                    let list_req = serde_json::to_string(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "session/list",
                        "params": { "cwd": "" }
                    }))
                    .unwrap_or_default();
                    let _ = stdin.write_all(format!("{}\n", list_req).as_bytes()).await;
                    let _ = stdin.flush().await;
                }
                Some(2) => {
                    if let Some(err) = val.get("error") {
                        let msg = err
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Error")
                            .to_string();
                        let code = err.get("code").and_then(|v| v.as_i64()).unwrap_or(0);
                        list_res = Err(format!("{} (code {})", msg, code));
                    } else {
                        list_res = Ok(val.get("result").cloned().unwrap_or(Value::Null));
                    }
                    break;
                }
                _ => {}
            }
        }
        Ok::<(), String>(())
    })
    .await;

    super::binary::kill_process_tree(&mut child).await;
    probe_res.map_err(|_| "ACP probe timed out".to_string())??;
    Ok((init_res, list_res))
}

async fn handle_acp_session_update(
    app: &AppHandle,
    store: &ThreadStore,
    provider_id: AgentProviderId,
    session_to_local: &Arc<Mutex<HashMap<String, String>>>,
    active_turns: &Arc<Mutex<HashMap<String, AcpActiveTurn>>>,
    params: &Value,
) {
    let Some(session_id) = params.get("sessionId").and_then(|v| v.as_str()) else {
        return;
    };
    let Some(update) = params.get("update") else {
        return;
    };
    let local_tid = {
        let map = session_to_local.lock().await;
        map.get(session_id).cloned()
    };
    let Some(local_tid) = local_tid else {
        return;
    };

    let update_type = update
        .get("sessionUpdate")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    match update_type {
        "agent_message_chunk" => {
            let chunk_text = extract_acp_content_text(update.get("content"));
            if chunk_text.is_empty() {
                return;
            }
            let turn_info = {
                let mut guard = active_turns.lock().await;
                if let Some(turn) = guard.get_mut(session_id) {
                    let pid = turn
                        .text_part_id
                        .get_or_insert_with(|| format!("txt_{}", turn.message_id))
                        .clone();
                    let chunk = turn.text_redactor.push(&chunk_text);
                    (!chunk.is_empty()).then(|| {
                        (
                            turn.project_path.clone(),
                            turn.message_id.clone(),
                            pid,
                            chunk,
                        )
                    })
                } else {
                    None
                }
            };
            if let Some((project_path, msg_id, part_id, chunk_text)) = turn_info {
                let _ = store
                    .mutate_thread_memory(&project_path, &local_tid, |t| {
                        ThreadStore::append_delta_in_thread(
                            t,
                            &msg_id,
                            &part_id,
                            "text",
                            &chunk_text,
                        );
                    })
                    .await;
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::PartDelta {
                        thread_id: local_tid,
                        message_id: msg_id,
                        part_id,
                        part_type: "text".to_string(),
                        delta: chunk_text,
                    },
                );
            }
        }
        "agent_thought_chunk" => {
            let chunk_text = extract_acp_content_text(update.get("content"));
            if chunk_text.is_empty() {
                return;
            }
            let turn_info = {
                let mut guard = active_turns.lock().await;
                if let Some(turn) = guard.get_mut(session_id) {
                    let pid = turn
                        .reasoning_part_id
                        .get_or_insert_with(|| format!("thk_{}", turn.message_id))
                        .clone();
                    let chunk = turn.reasoning_redactor.push(&chunk_text);
                    (!chunk.is_empty()).then(|| {
                        (
                            turn.project_path.clone(),
                            turn.message_id.clone(),
                            pid,
                            chunk,
                        )
                    })
                } else {
                    None
                }
            };
            if let Some((project_path, msg_id, part_id, chunk_text)) = turn_info {
                let _ = store
                    .mutate_thread_memory(&project_path, &local_tid, |t| {
                        ThreadStore::append_delta_in_thread(
                            t,
                            &msg_id,
                            &part_id,
                            "reasoning",
                            &chunk_text,
                        );
                    })
                    .await;
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::PartDelta {
                        thread_id: local_tid,
                        message_id: msg_id,
                        part_id,
                        part_type: "reasoning".to_string(),
                        delta: chunk_text,
                    },
                );
            }
        }
        "tool_call" | "tool_call_update" => {
            let turn_info = {
                let guard = active_turns.lock().await;
                guard
                    .get(session_id)
                    .map(|t| (t.project_path.clone(), t.message_id.clone()))
            };
            let Some((project_path, msg_id)) = turn_info else {
                return;
            };
            if let Some(mut part) = parse_acp_tool_call(update) {
                let _ = store
                    .mutate_thread(&project_path, &local_tid, |t| {
                        if let Some(message) = t.messages.iter_mut().find(|m| m.id == msg_id) {
                            if let Some(previous) =
                                message.parts.iter().find(|p| p.id() == part.id())
                            {
                                merge_acp_tool_update(&mut part, previous, update);
                            }
                            if let AgentPart::Tool {
                                status,
                                tool,
                                file_path: Some(path),
                                ..
                            } = &part
                            {
                                if status == "completed"
                                    && matches!(tool.as_str(), "edit" | "write" | "delete")
                                    && !message.changed_files.contains(path)
                                {
                                    message.changed_files.push(path.clone());
                                }
                            }
                        }
                        ThreadStore::upsert_part_in_thread(t, &msg_id, part.clone());
                    })
                    .await;
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::PartUpdated {
                        thread_id: local_tid,
                        message_id: msg_id,
                        part,
                    },
                );
            }
        }
        "plan" => {
            if let Some(tasks) = parse_acp_plan(update) {
                if let Some(project_path) = get_turn_project(active_turns, session_id).await {
                    let _ = store
                        .mutate_thread(&project_path, &local_tid, |t| {
                            ThreadStore::set_tasks(t, tasks.clone());
                        })
                        .await;
                }
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::PlanUpdated {
                        thread_id: local_tid,
                        tasks,
                    },
                );
            }
        }
        "usage_update" => {
            if let Some(project_path) = get_turn_project(active_turns, session_id).await {
                if let Some(mgr) = app.try_state::<super::AgentManagerState>() {
                    if let Ok(log) = mgr.get_usage_log(app).await {
                        let model = store.get_thread_model(&project_path, &local_tid).await;
                        let _ = log
                            .record_acp_update(
                                provider_id,
                                &project_path,
                                &local_tid,
                                model.as_deref(),
                                update,
                            )
                            .await;
                    }
                }
            }
            if let Some(usage) = parse_acp_usage(update) {
                if let Some(project_path) = get_turn_project(active_turns, session_id).await {
                    let _ = store
                        .mutate_thread(&project_path, &local_tid, |t| {
                            ThreadStore::set_usage(t, usage.clone());
                        })
                        .await;
                }
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::TokenUsageUpdated {
                        thread_id: local_tid,
                        usage,
                    },
                );
            }
        }
        "available_commands_update" => {
            if let Some(arr) = update.get("availableCommands").and_then(|v| v.as_array()) {
                let commands: Vec<SlashCommandInfo> = arr
                    .iter()
                    .filter_map(|c| {
                        let name = c.get("name")?.as_str()?.to_string();
                        Some(SlashCommandInfo {
                            name,
                            description: c
                                .get("description")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string(),
                            argument_hint: c
                                .get("input")
                                .and_then(|i| i.get("hint"))
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                        })
                    })
                    .collect();
                let _ = app.emit_to(
                    "main",
                    "agent-event",
                    AgentStreamEvent::CommandsUpdated {
                        provider_id,
                        commands,
                    },
                );
            }
        }
        _ => {}
    }
}

async fn get_turn_project(
    active_turns: &Arc<Mutex<HashMap<String, AcpActiveTurn>>>,
    session_id: &str,
) -> Option<String> {
    active_turns
        .lock()
        .await
        .get(session_id)
        .map(|t| t.project_path.clone())
}

#[allow(clippy::too_many_arguments)]
async fn handle_acp_agent_request(
    app: &AppHandle,
    store: &ThreadStore,
    stdin_tx: &mpsc::UnboundedSender<String>,
    project_root: &str,
    thread_id: &str,
    thread_project: &str,
    thread_worktree: Option<&str>,
    active_turns: &Arc<Mutex<HashMap<String, AcpActiveTurn>>>,
    session_to_local: &Arc<Mutex<HashMap<String, String>>>,
    pending_permissions: &Arc<Mutex<HashMap<String, PendingAcpPermission>>>,
    terminals: &Arc<Mutex<HashMap<String, AcpTerminalProcess>>>,
    method: &str,
    rpc_id: Value,
    params: &Value,
) {
    let session_id_param = params
        .get("sessionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let active_turn = active_turns.lock().await.get(session_id_param).cloned();
    let project_state = app.state::<std::sync::Mutex<crate::commands::fs::ProjectState>>();
    if active_turn.is_none()
        || crate::commands::fs::require_open_project(&project_state, thread_project).is_err()
    {
        send_rpc_error(
            stdin_tx,
            rpc_id,
            -32000,
            "ACP requests require an active turn in the open project.",
        );
        return;
    }
    if matches!(method, "fs/write_text_file" | "terminal/create") {
        if let Err(error) = host_approval(active_turn.as_ref(), method == "terminal/create") {
            send_rpc_error(stdin_tx, rpc_id, -32000, error);
            return;
        }
    }
    let project_root = active_turn
        .as_ref()
        .map_or(project_root, |turn| turn.workspace_path.as_str());
    match method {
        "session/request_permission" => {
            let session_id = params
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let local_tid = {
                session_to_local
                    .lock()
                    .await
                    .get(session_id)
                    .cloned()
                    .unwrap_or_default()
            };
            if local_tid.is_empty() {
                send_rpc_error(stdin_tx, rpc_id, -32000, "Unknown session");
                return;
            }
            let tool_call = params.get("toolCall").cloned().unwrap_or_else(|| json!({}));
            let tool_call_id = tool_call
                .get("toolCallId")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let title = tool_call
                .get("title")
                .and_then(|v| v.as_str())
                .unwrap_or("Approve Tool Execution")
                .to_string();
            let tool_name = tool_call
                .get("kind")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            if active_turn
                .as_ref()
                .is_some_and(|turn| turn.interaction_mode == InteractionMode::Plan)
                && !matches!(tool_name.as_str(), "read" | "search" | "think")
            {
                send_rpc_ok(stdin_tx, rpc_id, json!({"outcome":{"outcome":"cancelled"}}));
                return;
            }
            let raw_input = tool_call
                .get("rawInput")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let (file_path, diff) = acp_approval_edit_preview(&tool_call, &raw_input, &tool_name);
            let command = raw_input
                .get("command")
                .and_then(|v| v.as_str())
                .or_else(|| raw_input.get("CommandLine").and_then(|v| v.as_str()))
                .map(|s| s.to_string());

            let options: Vec<PermissionOption> = params
                .get("options")
                .and_then(|o| o.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|o| {
                            Some(PermissionOption {
                                id: o.get("optionId")?.as_str()?.to_string(),
                                label: o.get("name")?.as_str()?.to_string(),
                                kind: o
                                    .get("kind")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("allow_once")
                                    .to_string(),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();

            let interaction_id = uuid::Uuid::new_v4().to_string();
            let interaction = PendingInteraction::Approval {
                id: interaction_id.clone(),
                thread_id: local_tid.clone(),
                tool_call_id,
                tool_name,
                title,
                command,
                file_path,
                diff,
                reason: None,
                input: raw_input,
                options: options.clone(),
            };

            pending_permissions.lock().await.insert(
                interaction_id,
                PendingAcpPermission {
                    rpc_id,
                    local_thread_id: local_tid.clone(),
                    project_path: thread_project.to_string(),
                    options,
                },
            );

            let _ = store
                .mutate_thread(thread_project, &local_tid, |t| {
                    ThreadStore::set_pending_interaction(t, Some(interaction.clone()));
                    t.summary.status = "waiting_input".to_string();
                })
                .await;

            let _ = app.emit_to(
                "main",
                "agent-event",
                AgentStreamEvent::InteractionRequested {
                    thread_id: local_tid.clone(),
                    interaction,
                },
            );
            let _ = app.emit_to(
                "main",
                "agent-event",
                AgentStreamEvent::TurnStatus {
                    thread_id: local_tid,
                    message_id: None,
                    status: "waiting_input".to_string(),
                    error: None,
                },
            );
        }
        "fs/read_text_file" => {
            let Some(path_str) = params.get("path").and_then(|v| v.as_str()) else {
                send_rpc_error(stdin_tx, rpc_id, -32602, "Missing path");
                return;
            };
            match validate_acp_path(path_str, project_root).await {
                Ok(resolved) => match tokio::fs::read_to_string(&resolved).await {
                    Ok(content) => {
                        let start_line = params.get("line").and_then(|v| v.as_u64()).unwrap_or(1);
                        let limit = params.get("limit").and_then(|v| v.as_u64());
                        let sliced = if start_line > 1 || limit.is_some() {
                            let lines: Vec<&str> = content.lines().collect();
                            let skip = (start_line.saturating_sub(1)) as usize;
                            let take = limit.map(|l| l as usize).unwrap_or(lines.len());
                            lines
                                .into_iter()
                                .skip(skip)
                                .take(take)
                                .collect::<Vec<_>>()
                                .join("\n")
                        } else {
                            content
                        };
                        send_rpc_ok(stdin_tx, rpc_id, json!({ "content": sliced }));
                    }
                    Err(e) => send_rpc_error(stdin_tx, rpc_id, -32000, &e.to_string()),
                },
                Err(e) => send_rpc_error(stdin_tx, rpc_id, -32000, &e),
            }
        }
        "fs/write_text_file" => {
            let Some(path_str) = params.get("path").and_then(|v| v.as_str()) else {
                send_rpc_error(stdin_tx, rpc_id, -32602, "Missing path");
                return;
            };
            let Some(content) = params.get("content").and_then(Value::as_str) else {
                send_rpc_error(stdin_tx, rpc_id, -32602, "Missing content");
                return;
            };
            let Some(turn) = active_turn.as_ref() else {
                return;
            };
            let resolved = match validate_acp_path(path_str, project_root).await {
                Ok(path) => path,
                Err(error) => {
                    send_rpc_error(stdin_tx, rpc_id, -32000, &error);
                    return;
                }
            };
            let preview: String = content.chars().take(1200).collect();
            let omitted = if preview.len() < content.len() {
                " (preview)"
            } else {
                ""
            };
            if host_approval(Some(turn), false) == Ok(true)
                && !approve_host_action(
                    app,
                    "Approve ACP file write",
                    "An ACP agent is requesting permission to write a file.",
                    &[
                        &format!("File: {resolved:?}"),
                        &format!("New contents{omitted}, {} bytes:\n{preview}", content.len()),
                    ],
                )
                .await
            {
                send_rpc_error(stdin_tx, rpc_id, -32000, "File write was declined.");
                return;
            }
            let manager = app.state::<super::AgentManagerState>();
            let Ok(_lifecycle) = manager.lifecycle.try_read() else {
                send_rpc_error(stdin_tx, rpc_id, -32000, "The ACP turn was stopped.");
                return;
            };
            let live = active_turns.lock().await;
            if !live
                .get(session_id_param)
                .is_some_and(|active| active.message_id == turn.message_id)
                || validate_acp_path(path_str, project_root).await.as_ref() != Ok(&resolved)
            {
                send_rpc_error(
                    stdin_tx,
                    rpc_id,
                    -32000,
                    "The ACP turn or file changed during approval.",
                );
                return;
            }
            match write_acp_file(path_str, project_root, content).await {
                Ok((path, old_text)) => {
                    {
                        let id = format!("acp_write_{}", uuid::Uuid::new_v4());
                        let part = AgentPart::Tool {
                            id: id.clone(),
                            call_id: id,
                            tool: "write".into(),
                            title: None,
                            status: "completed".into(),
                            input: json!({ "_orchestraDiffs": [{
                                "path": path, "oldText": old_text, "newText": content,
                            }] }),
                            output: None,
                            error: None,
                            file_path: path,
                            diff: None,
                            parent_tool_call_id: None,
                            orchestration_audit: false,
                        };
                        let _ = store
                            .mutate_thread(&turn.project_path, &turn.local_thread_id, |thread| {
                                ThreadStore::upsert_part_in_thread(thread, &turn.message_id, part);
                            })
                            .await;
                    }
                    send_rpc_ok(stdin_tx, rpc_id, json!({}));
                }
                Err(e) => send_rpc_error(stdin_tx, rpc_id, -32000, &e),
            }
        }
        "terminal/create" => {
            let Some(command_str) = params
                .get("command")
                .and_then(|v| v.as_str())
                .filter(|command| !command.trim().is_empty())
            else {
                send_rpc_error(stdin_tx, rpc_id, -32602, "Missing terminal command");
                return;
            };
            let args = match params
                .get("args")
                .filter(|value| !value.is_null())
                .map(|value| serde_json::from_value::<Vec<String>>(value.clone()))
                .transpose()
            {
                Ok(args) => args.unwrap_or_default(),
                Err(_) => {
                    send_rpc_error(stdin_tx, rpc_id, -32602, "Invalid terminal arguments");
                    return;
                }
            };
            let requested_cwd = params
                .get("cwd")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("");
            let approved_cwd = match validate_acp_terminal_cwd(
                store,
                thread_id,
                requested_cwd,
                project_root,
                thread_project,
                thread_worktree,
            )
            .await
            {
                Ok(path) => path,
                Err(error) => {
                    send_rpc_error(stdin_tx, rpc_id, -32000, &error);
                    return;
                }
            };
            let approved =
                match request_acp_terminal_approval(app, command_str, &args, &approved_cwd) {
                    Ok(reply) => {
                        timeout(Duration::from_secs(60), reply)
                            .await
                            .ok()
                            .and_then(Result::ok)
                            == Some(MessageDialogResult::Custom(ALLOW_ACP_TERMINAL.into()))
                    }
                    Err(_) => false,
                };
            if !approved {
                send_rpc_error(stdin_tx, rpc_id, -32000, "Terminal command was declined.");
                return;
            }
            let manager = app.state::<super::AgentManagerState>();
            let Ok(_lifecycle) = manager.lifecycle.try_read() else {
                send_rpc_error(stdin_tx, rpc_id, -32000, "The ACP turn was stopped.");
                return;
            };
            let live = active_turns.lock().await;
            if !live
                .get(session_id_param)
                .zip(active_turn.as_ref())
                .is_some_and(|(active, original)| active.message_id == original.message_id)
                || validate_acp_terminal_cwd(
                    store,
                    thread_id,
                    requested_cwd,
                    project_root,
                    thread_project,
                    thread_worktree,
                )
                .await
                .as_ref()
                    != Ok(&approved_cwd)
            {
                send_rpc_error(
                    stdin_tx,
                    rpc_id,
                    -32000,
                    "The ACP turn or working directory changed during approval.",
                );
                return;
            }
            match spawn_terminal_process(command_str, &args, &approved_cwd).await {
                Ok(mut child) => {
                    let tid = uuid::Uuid::new_v4().to_string();
                    let out_buf = Arc::new(Mutex::new(String::new()));
                    let truncated = Arc::new(Mutex::new(false));
                    let stdout = child.stdout.take();
                    let stderr = child.stderr.take();
                    let (exit_tx, exit_rx) = watch::channel::<Option<i32>>(None);
                    let (kill_tx, mut kill_rx) = oneshot::channel::<()>();

                    if let Some(mut s) = stdout {
                        let buf = out_buf.clone();
                        let trunc = truncated.clone();
                        tokio::spawn(async move {
                            let mut chunk = [0u8; 4096];
                            while let Ok(n) = s.read(&mut chunk).await {
                                if n == 0 {
                                    break;
                                }
                                append_capped_output(
                                    &buf,
                                    &trunc,
                                    &String::from_utf8_lossy(&chunk[..n]),
                                )
                                .await;
                            }
                        });
                    }
                    if let Some(mut s) = stderr {
                        let buf = out_buf.clone();
                        let trunc = truncated.clone();
                        tokio::spawn(async move {
                            let mut chunk = [0u8; 4096];
                            while let Ok(n) = s.read(&mut chunk).await {
                                if n == 0 {
                                    break;
                                }
                                append_capped_output(
                                    &buf,
                                    &trunc,
                                    &String::from_utf8_lossy(&chunk[..n]),
                                )
                                .await;
                            }
                        });
                    }

                    // Exclusive ownership of `child` inside the wait task eliminates
                    // mutex deadlocks between `wait()` and `terminal/kill`.
                    tokio::spawn(async move {
                        #[cfg(unix)]
                        let group = child.id();
                        let code = tokio::select! {
                            status = child.wait() => {
                                status.ok().and_then(|s| s.code()).unwrap_or(0)
                            }
                            _ = &mut kill_rx => {
                                super::binary::kill_process_tree(&mut child).await;
                                -1
                            }
                        };
                        #[cfg(unix)]
                        if let Some(group) = group {
                            super::binary::kill_process_group(group);
                        }
                        let _ = exit_tx.send(Some(code));
                    });

                    terminals.lock().await.insert(
                        tid.clone(),
                        AcpTerminalProcess {
                            output: out_buf,
                            truncated,
                            exit_rx,
                            kill_tx: Arc::new(Mutex::new(Some(kill_tx))),
                        },
                    );
                    send_rpc_ok(stdin_tx, rpc_id, json!({ "terminalId": tid }));
                }
                Err(e) => send_rpc_error(stdin_tx, rpc_id, -32000, &e),
            }
        }
        "terminal/output" => {
            let tid = params
                .get("terminalId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            if let Some(term) = terminals.lock().await.get(tid) {
                let output = term.output.lock().await.clone();
                let is_truncated = *term.truncated.lock().await;
                let code = *term.exit_rx.borrow();
                let mut payload = serde_json::Map::new();
                payload.insert("output".to_string(), json!(output));
                payload.insert("truncated".to_string(), json!(is_truncated));
                if let Some(c) = code {
                    payload.insert("exitStatus".to_string(), json!({ "exitCode": c }));
                }
                send_rpc_ok(stdin_tx, rpc_id, Value::Object(payload));
            } else {
                send_rpc_error(stdin_tx, rpc_id, -32000, "Terminal not found");
            }
        }
        "terminal/wait_for_exit" => {
            let tid = params
                .get("terminalId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let exit_rx_opt = terminals.lock().await.get(&tid).map(|t| t.exit_rx.clone());
            if let Some(mut exit_rx) = exit_rx_opt {
                if let Some(c) = *exit_rx.borrow() {
                    send_rpc_ok(stdin_tx, rpc_id, json!({ "exitCode": c }));
                    return;
                }
                // Spawn wait off the stdout reader task so ACP stream never stalls
                let tx_clone = stdin_tx.clone();
                tokio::spawn(async move {
                    let wait_res = timeout(Duration::from_secs(60), async {
                        loop {
                            if let Some(c) = *exit_rx.borrow() {
                                return Some(c);
                            }
                            if exit_rx.changed().await.is_err() {
                                return *exit_rx.borrow();
                            }
                        }
                    })
                    .await;
                    match wait_res {
                        Ok(Some(c)) => send_rpc_ok(&tx_clone, rpc_id, json!({ "exitCode": c })),
                        Ok(None) => send_rpc_error(
                            &tx_clone,
                            rpc_id,
                            -32000,
                            "Terminal closed unexpectedly",
                        ),
                        Err(_) => send_rpc_error(
                            &tx_clone,
                            rpc_id,
                            -32000,
                            "Timed out waiting for terminal",
                        ),
                    }
                });
            } else {
                send_rpc_error(stdin_tx, rpc_id, -32000, "Terminal not found");
            }
        }
        "terminal/kill" => {
            let tid = params
                .get("terminalId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let kill_tx_arc = terminals.lock().await.get(tid).map(|t| t.kill_tx.clone());
            if let Some(arc) = kill_tx_arc {
                if let Some(tx) = arc.lock().await.take() {
                    let _ = tx.send(());
                }
            }
            send_rpc_ok(stdin_tx, rpc_id, json!({}));
        }
        "terminal/release" => {
            let tid = params
                .get("terminalId")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let terminal = terminals.lock().await.remove(tid);
            if let Some(terminal) = terminal {
                terminal.stop().await;
            }
            send_rpc_ok(stdin_tx, rpc_id, json!({}));
        }
        _ => {
            send_rpc_error(
                stdin_tx,
                rpc_id,
                -32601,
                &format!("Unsupported method: {}", method),
            );
        }
    }
}

async fn append_capped_output(buf: &Arc<Mutex<String>>, truncated: &Arc<Mutex<bool>>, chunk: &str) {
    let mut guard = buf.lock().await;
    if guard.len() >= MAX_ACP_TERMINAL_OUTPUT_BYTES {
        *truncated.lock().await = true;
        return;
    }
    let remaining = MAX_ACP_TERMINAL_OUTPUT_BYTES - guard.len();
    if chunk.len() <= remaining {
        guard.push_str(chunk);
    } else {
        let mut end = remaining;
        while end > 0 && !chunk.is_char_boundary(end) {
            end -= 1;
        }
        guard.push_str(&chunk[..end]);
        *truncated.lock().await = true;
    }
}

async fn validate_acp_path(path_str: &str, project_root: &str) -> Result<PathBuf, String> {
    let canonical_root = tokio::fs::canonicalize(project_root)
        .await
        .map_err(|e| e.to_string())?;
    let target = if Path::new(path_str).is_absolute() {
        PathBuf::from(path_str)
    } else {
        canonical_root.join(path_str)
    };
    let canonical_target = tokio::fs::canonicalize(&target)
        .await
        .map_err(|e| e.to_string())?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err("Access denied: path outside project root".to_string());
    }
    Ok(canonical_target)
}

async fn write_acp_file(
    path_str: &str,
    project_root: &str,
    content: &str,
) -> Result<(Option<String>, Option<String>), String> {
    let _writes = PROJECT_WRITES.lock().await;
    let target = resolve_acp_path(path_str, project_root)?;
    let project_root = dunce::simplified(Path::new(project_root)).to_owned();
    let content = content.to_owned();
    tokio::task::spawn_blocking(move || {
        let target = canonical_path_in_project(&target, &project_root)?;
        let relative = target
            .strip_prefix(&project_root)
            .map_err(|e| e.to_string())?;
        let old_text = read_bounded_project_file(&project_root, relative, 4 * 1024 * 1024)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok());
        write_project_file(&project_root, &target, content.as_bytes())
            .map_err(|e| e.to_string())?;
        Ok((relative.to_str().map(str::to_owned), old_text))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn resolve_acp_path(path: &str, root: &str) -> Result<PathBuf, String> {
    // Check before joining because Windows verbatim paths normalize parent components.
    if Path::new(path)
        .components()
        .any(|part| part == Component::ParentDir)
    {
        return Err("Parent components are not allowed in ACP paths".into());
    }
    Ok(Path::new(root).join(path))
}

async fn validate_acp_terminal_cwd(
    store: &ThreadStore,
    thread_id: &str,
    requested_cwd: &str,
    workspace: &str,
    thread_project: &str,
    thread_worktree: Option<&str>,
) -> Result<PathBuf, String> {
    let thread = store
        .get_thread(thread_project, thread_id)
        .await?
        .ok_or_else(|| "Thread record not found for ACP terminal".to_string())?;
    if thread.summary.workspace_path.as_deref() != thread_worktree {
        return Err("Thread worktree does not match the stored thread record".into());
    }

    let cwd = resolve_acp_path(requested_cwd, workspace)?;
    let canonical_project = tokio::fs::canonicalize(thread_project)
        .await
        .map_err(|e| e.to_string())?;
    // Worktree creation uses the native canonical spelling as the storage key.
    let expected_worktrees_dir = store.worktrees_dir(&canonical_project.to_string_lossy());
    let project_root = dunce::simplified(Path::new(thread_project)).to_owned();
    let thread_worktree = thread_worktree.map(str::to_owned);
    tokio::task::spawn_blocking(move || {
        let cwd = dunce::canonicalize(cwd).map_err(|e| e.to_string())?;
        let canonical_project = dunce::simplified(&canonical_project);
        let in_project = canonical_project == project_root && cwd.starts_with(canonical_project);
        if !in_project {
            let outside_scope =
                "The terminal working directory is outside the thread's project and worktree";
            let worktree = thread_worktree.as_deref().ok_or(outside_scope)?;
            let wt_path = dunce::simplified(Path::new(worktree));
            if !wt_path.is_absolute() || !cwd.starts_with(wt_path) {
                return Err(outside_scope.into());
            }
            let canonical_wt = dunce::canonicalize(wt_path).map_err(|e| e.to_string())?;
            if canonical_wt != wt_path {
                return Err("Thread worktree must be canonical".into());
            }
            let canonical_worktrees_dir = dunce::canonicalize(&expected_worktrees_dir)
                .map_err(|_| "Thread worktree directory does not exist".to_string())?;
            if !canonical_wt.starts_with(&canonical_worktrees_dir)
                || canonical_wt == canonical_worktrees_dir
            {
                return Err(
                    "Thread worktree must reside inside the store's worktrees directory".into(),
                );
            }
        }
        if !std::fs::symlink_metadata(&cwd).is_ok_and(|metadata| metadata.is_dir()) {
            return Err("The terminal working directory must be an existing directory".into());
        }
        Ok(cwd)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
async fn spawn_acp_terminal(
    command: &str,
    args: &[String],
    requested_cwd: &str,
    workspace: &str,
    store: &ThreadStore,
    thread_id: &str,
    thread_project: &str,
    thread_worktree: Option<&str>,
    request_approval: impl FnOnce(&Path) -> Result<oneshot::Receiver<MessageDialogResult>, String>,
) -> Result<Child, String> {
    let cwd = validate_acp_terminal_cwd(
        store,
        thread_id,
        requested_cwd,
        workspace,
        thread_project,
        thread_worktree,
    )
    .await?;
    let response = request_approval(&cwd)?.await;
    if response != Ok(MessageDialogResult::Custom(ALLOW_ACP_TERMINAL.into())) {
        return Err("Terminal command was declined".into());
    }

    if validate_acp_terminal_cwd(
        store,
        thread_id,
        requested_cwd,
        workspace,
        thread_project,
        thread_worktree,
    )
    .await
    .as_ref()
        != Ok(&cwd)
    {
        return Err("Terminal working directory changed".into());
    }
    spawn_terminal_process(command, args, &cwd).await
}

async fn spawn_terminal_process(
    command: &str,
    args: &[String],
    cwd: &Path,
) -> Result<Child, String> {
    let mut cmd = spawn_cli_command(command, args, "").await;
    super::binary::isolate_process_group(&mut cmd);
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| e.to_string())
}

async fn approve_host_action(app: &AppHandle, title: &str, prompt: &str, details: &[&str]) -> bool {
    let Ok(dialog) = approval_dialog(app, prompt, details) else {
        return false;
    };
    let (send, receive) = oneshot::channel();
    dialog
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::YesNo)
        .show(move |approved| {
            let _ = send.send(approved);
        });
    timeout(Duration::from_secs(60), receive)
        .await
        .ok()
        .and_then(Result::ok)
        == Some(true)
}

fn request_acp_terminal_approval(
    app: &AppHandle,
    command: &str,
    args: &[String],
    cwd: &Path,
) -> Result<oneshot::Receiver<MessageDialogResult>, String> {
    let (send, receive) = oneshot::channel();
    approval_dialog(
        app,
        "An ACP agent is requesting permission to run a terminal command.",
        &[
            &format!("Command: {command:?}"),
            &format!("Arguments: {args:?}"),
            &format!("Working directory: {cwd:?}"),
        ],
    )?
    .title("Approve terminal command")
    .kind(MessageDialogKind::Warning)
    .buttons(MessageDialogButtons::YesNoCancelCustom(
        "Deny".into(),
        ALLOW_ACP_TERMINAL.into(),
        "Cancel".into(),
    ))
    .show_with_result(move |result| {
        let _ = send.send(result);
    });
    Ok(receive)
}

fn send_rpc_ok(stdin_tx: &mpsc::UnboundedSender<String>, id: Value, result: Value) {
    if let Ok(line) = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })) {
        let _ = stdin_tx.send(line);
    }
}

fn send_rpc_error(stdin_tx: &mpsc::UnboundedSender<String>, id: Value, code: i64, message: &str) {
    if let Ok(line) = serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })) {
        let _ = stdin_tx.send(line);
    }
}

fn extract_acp_content_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.get("text").and_then(|v| v.as_str()) {
        return s.to_string();
    }
    if let Some(arr) = val.as_array() {
        return arr
            .iter()
            .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

fn merge_acp_tool_update(part: &mut AgentPart, previous: &AgentPart, update: &Value) {
    let AgentPart::Tool {
        tool,
        status,
        title,
        input,
        file_path,
        diff,
        ..
    } = part
    else {
        return;
    };
    let AgentPart::Tool {
        tool: old_tool,
        status: old_status,
        title: old_title,
        input: old_input,
        file_path: old_path,
        diff: old_diff,
        ..
    } = previous
    else {
        return;
    };
    if update.get("kind").is_none() {
        tool.clone_from(old_tool);
    }
    if update.get("status").is_none() {
        status.clone_from(old_status);
    }
    if title.is_none() {
        title.clone_from(old_title);
    }
    if file_path.is_none() {
        file_path.clone_from(old_path);
    }
    let recorded = input.get("_orchestraDiffs").cloned();
    if update.get("rawInput").is_none() {
        input.clone_from(old_input);
    }
    if let Some(recorded) = recorded.or_else(|| old_input.get("_orchestraDiffs").cloned()) {
        if let Some(input) = input.as_object_mut() {
            input.insert("_orchestraDiffs".into(), recorded);
        }
    }
    if diff.is_none() {
        diff.clone_from(old_diff);
    }
}

pub fn parse_acp_tool_call(update: &Value) -> Option<AgentPart> {
    let call_id = update.get("toolCallId")?.as_str()?.to_string();
    let title = update
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let kind = update
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("other")
        .to_string();
    let raw_status = update
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("pending");
    let status = match raw_status {
        "in_progress" | "running" => "running",
        "completed" => "completed",
        "failed" | "error" => "error",
        _ => "pending",
    }
    .to_string();

    let mut input = update.get("rawInput").cloned().unwrap_or_else(|| json!({}));
    if let Some(input) = input.as_object_mut() {
        input.remove("_orchestraDiffs");
    }
    let mut edit_diffs = Vec::new();
    let output_val = update.get("rawOutput");
    let mut output = output_val.map(|v| {
        if let Some(s) = v.as_str() {
            s.to_string()
        } else {
            serde_json::to_string_pretty(v).unwrap_or_default()
        }
    });

    let mut diff: Option<String> = None;
    let mut file_path = acp_tool_location(update);

    if let Some(content_arr) = update.get("content").and_then(|c| c.as_array()) {
        for c in content_arr {
            let ctype = c.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if ctype == "diff" {
                edit_diffs.push(
                    json!({ "path": c["path"], "oldText": c["oldText"], "newText": c["newText"] }),
                );
                if file_path.is_none() {
                    file_path = c
                        .get("path")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                }
                let old_t = c.get("oldText").and_then(|v| v.as_str()).unwrap_or("");
                let new_t = c.get("newText").and_then(|v| v.as_str()).unwrap_or("");
                diff = Some(format!("--- before\n{}\n+++ after\n{}", old_t, new_t));
            } else if output.is_none() {
                let txt = extract_acp_content_text(c.get("content"));
                if !txt.is_empty() {
                    output = Some(txt);
                }
            }
        }
    }

    if !edit_diffs.is_empty() {
        if !input.is_object() {
            input = json!({});
        }
        input["_orchestraDiffs"] = json!(edit_diffs);
    }
    let tool = match kind.as_str() {
        "read" => "read",
        "edit" => "edit",
        "delete" => "delete",
        "execute" | "terminal" => "bash",
        "search" => "grep",
        "fetch" => "webfetch",
        other => other,
    }
    .to_string();

    Some(AgentPart::Tool {
        id: format!("tool_{}", call_id),
        call_id,
        tool,
        title,
        status: status.clone(),
        input,
        output: if status == "error" {
            None
        } else {
            output.clone()
        },
        error: if status == "error" { output } else { None },
        file_path,
        diff,
        parent_tool_call_id: None,
        orchestration_audit: false,
    })
}

fn acp_tool_location(tool_call: &Value) -> Option<String> {
    tool_call
        .get("locations")
        .and_then(Value::as_array)?
        .first()?
        .get("path")?
        .as_str()
        .map(str::to_owned)
}

fn acp_approval_edit_preview(
    tool_call: &Value,
    raw_input: &Value,
    kind: &str,
) -> (Option<String>, Option<String>) {
    let (mut path, mut diff) = match parse_acp_tool_call(tool_call) {
        Some(AgentPart::Tool {
            file_path, diff, ..
        }) => (file_path, diff),
        _ => (acp_tool_location(tool_call), None),
    };
    if kind == "edit" {
        if path.is_none() {
            path = raw_input
                .get("Path")
                .and_then(Value::as_str)
                .map(str::to_owned);
        }
        if diff.is_none() {
            if let (Some(target), Some(replacement)) = (
                raw_input.get("Target").and_then(Value::as_str),
                raw_input.get("Replacement").and_then(Value::as_str),
            ) {
                diff = Some(format!("--- before\n{target}\n+++ after\n{replacement}"));
            }
        }
    }
    (path, diff)
}

pub fn parse_acp_plan(update: &Value) -> Option<Vec<PlanTaskItem>> {
    let entries = update
        .get("entries")
        .or_else(|| update.get("steps"))
        .and_then(|v| v.as_array())?;
    let items: Vec<PlanTaskItem> = entries
        .iter()
        .enumerate()
        .filter_map(|(i, e)| {
            let content = e
                .get("content")
                .or_else(|| e.get("title"))
                .or_else(|| e.get("step"))
                .and_then(|v| v.as_str())?
                .to_string();
            let status = e
                .get("status")
                .and_then(|v| v.as_str())
                .unwrap_or("pending")
                .to_string();
            let id = e
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("acp_step_{}", i));
            let priority = e
                .get("priority")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            Some(PlanTaskItem {
                id,
                content,
                status,
                priority,
            })
        })
        .collect();
    Some(items)
}

pub fn parse_acp_usage(update: &Value) -> Option<TokenUsageSnapshot> {
    let used = update.get("used").and_then(|v| v.as_u64()).unwrap_or(0);
    let size = update.get("size").and_then(|v| v.as_u64());
    let input_tokens = update
        .get("inputTokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(used);
    let output_tokens = update
        .get("outputTokens")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cost = update.get("cost").and_then(|c| {
        c.as_f64()
            .or_else(|| c.get("amount").and_then(|a| a.as_f64()))
    });

    Some(TokenUsageSnapshot {
        input_tokens,
        output_tokens,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        reasoning_tokens: 0,
        context_used_tokens: used.max(input_tokens),
        context_window_tokens: size,
        total_cost_usd: cost,
        model_usage: Vec::new(),
    })
}

/// Model id that leaves the choice to the agent's own configured default.
pub const PROVIDER_DEFAULT_MODEL: &str = "default";

fn provider_default_model() -> ModelInfo {
    ModelInfo {
        id: PROVIDER_DEFAULT_MODEL.to_string(),
        name: "Provider default".to_string(),
        description: Some("Uses the model configured in the agent CLI".to_string()),
        supports_effort: false,
        supported_effort_levels: Vec::new(),
        default_effort: None,
        supports_fast_mode: false,
        is_default: true,
        context_window: None,
    }
}

fn parse_agy_models_output(text: &str) -> Vec<ModelInfo> {
    let mut models = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim().trim_start_matches(['*', '-', '•']).trim();
        let looks_like_id = trimmed.split_whitespace().next().is_some_and(|id| {
            id.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':'))
                && id
                    .chars()
                    .any(|c| c.is_ascii_digit() || matches!(c, '-' | '/'))
        });
        if trimmed.is_empty()
            || !looks_like_id
            || trimmed.starts_with("Fetching")
            || trimmed.starts_with("Error:")
            || trimmed.starts_with("Available")
        {
            continue;
        }
        let (id, name) = match trimmed.split_once(char::is_whitespace) {
            Some((id, rest)) => {
                let label = rest.trim();
                let name = if label.is_empty() { id } else { label };
                (id, name)
            }
            None => (trimmed, trimmed),
        };
        models.push(ModelInfo {
            id: id.to_string(),
            name: name.to_string(),
            description: None,
            supports_effort: false,
            supported_effort_levels: Vec::new(),
            default_effort: None,
            supports_fast_mode: false,
            is_default: models.is_empty(),
            context_window: None,
        });
    }
    models
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::agent::types::RuntimeMode;

    #[test]
    fn host_permissions_require_live_turns_and_preserve_runtime_ceiling() {
        assert!(host_approval(None, false).is_err());
        assert!(host_approval(None, true).is_err());
        let mut turn = AcpActiveTurn {
            local_thread_id: "child".into(),
            project_path: "/paper".into(),
            workspace_path: "/paper".into(),
            message_id: "turn".into(),
            interaction_mode: InteractionMode::Plan,
            runtime_mode: RuntimeMode::FullAccess,
            text_part_id: None,
            reasoning_part_id: None,
            text_redactor: Default::default(),
            reasoning_redactor: Default::default(),
        };
        assert!(host_approval(Some(&turn), false).is_err());
        assert!(host_approval(Some(&turn), true).is_err());
        turn.interaction_mode = InteractionMode::Default;
        turn.runtime_mode = RuntimeMode::ApprovalRequired;
        assert_eq!(host_approval(Some(&turn), false), Ok(true));
        turn.runtime_mode = RuntimeMode::AutoAcceptEdits;
        assert_eq!(host_approval(Some(&turn), false), Ok(false));
        assert_eq!(host_approval(Some(&turn), true), Ok(true));
        let modes = ["accept-edits", "plan", "default"].map(str::to_owned);
        assert_eq!(
            select_acp_mode(
                &modes,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired
            ),
            Some("default")
        );
        assert_eq!(
            select_acp_mode(
                &modes,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits
            ),
            Some("accept-edits")
        );
        assert_eq!(
            select_acp_mode(&modes, InteractionMode::Plan, RuntimeMode::FullAccess),
            Some("plan")
        );
    }

    #[test]
    fn identifies_antigravity_executable_paths() {
        for path in [
            "/tools/Antigravity/adapter",
            "/opt/bin/agy",
            "C:\\tools\\AGY.EXE",
        ] {
            assert!(is_antigravity_path(path));
        }
        assert!(!is_antigravity_path("/tools/agp"));
    }

    #[tokio::test]
    async fn acp_write_rejects_parent_components_after_missing_directory() {
        let project = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(project.path()).unwrap();

        assert!(
            write_acp_file("nonexistent/../../outside", root.to_str().unwrap(), "text")
                .await
                .is_err()
        );
        assert!(!root.join("nonexistent").exists());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acp_write_resolves_existing_symlinks_and_rejects_dangling_ones() {
        let project = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(project.path()).unwrap();
        let resolved = root.join("resolved");
        tokio::fs::create_dir(&resolved).await.unwrap();
        std::os::unix::fs::symlink(&resolved, root.join("alias")).unwrap();
        std::os::unix::fs::symlink(root.join("missing"), root.join("dangling")).unwrap();
        let root_text = root.to_str().unwrap();

        write_acp_file("alias/new/file.tex", root_text, "first draft")
            .await
            .unwrap();
        write_acp_file("alias/new/file.tex", root_text, "draft")
            .await
            .unwrap();
        assert_eq!(
            tokio::fs::read_to_string(resolved.join("new/file.tex"))
                .await
                .unwrap(),
            "draft"
        );
        for path in ["dangling", "dangling/file.tex"] {
            assert!(write_acp_file(path, root_text, "text").await.is_err());
        }
    }

    async fn create_test_thread(
        store: &ThreadStore,
        project_path: &str,
        workspace_path: Option<&str>,
    ) -> String {
        let thread = store
            .create_thread(
                project_path.to_string(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                Some("Test Thread".to_string()),
            )
            .await
            .unwrap();
        if let Some(wt) = workspace_path {
            store
                .mutate_thread(project_path, &thread.summary.id, |t| {
                    t.summary.workspace_path = Some(wt.to_string());
                })
                .await
                .unwrap();
        }
        thread.summary.id
    }

    #[tokio::test]
    async fn acp_terminal_cwd_stays_in_the_thread_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        let subdir = project.join("workspace");
        tokio::fs::create_dir_all(&subdir).await.unwrap();
        let project_text = project.to_str().unwrap();
        let workspace_text = subdir.to_str().unwrap();
        let store = ThreadStore::new(root.join("agent_threads"));
        let thread_id = create_test_thread(&store, project_text, None).await;

        assert_eq!(
            validate_acp_terminal_cwd(&store, &thread_id, "", workspace_text, project_text, None)
                .await
                .unwrap(),
            subdir,
        );
        assert!(validate_acp_terminal_cwd(
            &store,
            &thread_id,
            "",
            root.to_str().unwrap(),
            project_text,
            None
        )
        .await
        .is_err());
        assert!(validate_acp_terminal_cwd(
            &store,
            &thread_id,
            "missing",
            workspace_text,
            project_text,
            None
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn acp_terminal_accepts_only_the_registered_worktree_and_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        let external_dir = root.join("external_worktree");
        tokio::fs::create_dir(&project).await.unwrap();
        tokio::fs::create_dir(&external_dir).await.unwrap();
        let project_path = project.to_str().unwrap();
        let store = ThreadStore::new(root.join("agent_threads"));
        let native_project = tokio::fs::canonicalize(&project).await.unwrap();
        let worktrees = store.worktrees_dir(&native_project.to_string_lossy());
        let own = worktrees.join("own-thread");
        let other = worktrees.join("other-thread");
        tokio::fs::create_dir_all(own.join("sections"))
            .await
            .unwrap();
        tokio::fs::create_dir_all(&other).await.unwrap();
        let native_worktree = tokio::fs::canonicalize(&own).await.unwrap();
        let workspace = native_worktree.to_str().unwrap();
        let thread_id = create_test_thread(&store, project_path, Some(workspace)).await;

        for (request, expected) in [
            ("", own.clone()),
            ("sections", own.join("sections")),
            (project_path, project.clone()),
        ] {
            assert_eq!(
                validate_acp_terminal_cwd(
                    &store,
                    &thread_id,
                    request,
                    workspace,
                    project_path,
                    Some(workspace),
                )
                .await
                .unwrap(),
                expected
            );
        }
        assert!(validate_acp_terminal_cwd(
            &store,
            &thread_id,
            other.to_str().unwrap(),
            workspace,
            project_path,
            Some(workspace),
        )
        .await
        .is_err());
        assert!(
            validate_acp_terminal_cwd(&store, &thread_id, "", workspace, project_path, None,)
                .await
                .is_err()
        );

        // A worktree outside the store's worktrees_dir must be rejected even if recorded on the thread.
        let external_text = external_dir.to_str().unwrap();
        let forged_thread_id = create_test_thread(&store, project_path, Some(external_text)).await;
        assert!(validate_acp_terminal_cwd(
            &store,
            &forged_thread_id,
            "",
            external_text,
            project_path,
            Some(external_text),
        )
        .await
        .is_err());

        // Passing a worktree that doesn't match the stored thread record must be rejected.
        assert!(validate_acp_terminal_cwd(
            &store,
            &thread_id,
            "",
            other.to_str().unwrap(),
            project_path,
            Some(other.to_str().unwrap()),
        )
        .await
        .is_err());

        tokio::fs::remove_dir_all(&own).await.unwrap();
        assert_eq!(
            validate_acp_terminal_cwd(
                &store,
                &thread_id,
                project_path,
                workspace,
                project_path,
                Some(workspace),
            )
            .await
            .unwrap(),
            project,
        );
    }

    #[tokio::test]
    async fn acp_terminal_never_spawns_on_denied_cancelled_or_dropped_approval() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        tokio::fs::create_dir(&project).await.unwrap();
        let project_text = project.to_str().unwrap();
        let store = ThreadStore::new(root.join("agent_threads"));
        let thread_id = create_test_thread(&store, project_text, None).await;
        let executable = std::env::current_exe().unwrap();
        for response in [
            Some(MessageDialogResult::Custom("Deny".into())),
            Some(MessageDialogResult::Custom("Cancel".into())),
            Some(MessageDialogResult::Cancel),
            None,
        ] {
            let result = spawn_acp_terminal(
                executable.to_str().unwrap(),
                &["--list".to_owned()],
                "",
                project_text,
                &store,
                &thread_id,
                project_text,
                None,
                |_| {
                    let (send, receive) = oneshot::channel();
                    if let Some(response) = response {
                        send.send(response).unwrap();
                    }
                    Ok(receive)
                },
            )
            .await;
            assert_eq!(result.unwrap_err(), "Terminal command was declined");
        }
    }

    #[tokio::test]
    async fn acp_terminal_never_spawns_on_refused_oversized_approval() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        tokio::fs::create_dir(&project).await.unwrap();
        let project_text = project.to_str().unwrap();
        let store = ThreadStore::new(root.join("agent_threads"));
        let thread_id = create_test_thread(&store, project_text, None).await;
        let executable = std::env::current_exe().unwrap();

        let result = spawn_acp_terminal(
            executable.to_str().unwrap(),
            &["--list".to_owned()],
            "",
            project_text,
            &store,
            &thread_id,
            project_text,
            None,
            |_| Err(crate::commands::util::OVERSIZED_APPROVAL_ERROR.to_owned()),
        )
        .await;
        assert_eq!(
            result.unwrap_err(),
            crate::commands::util::OVERSIZED_APPROVAL_ERROR
        );
    }

    #[tokio::test]
    async fn acp_terminal_spawns_when_approved() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        tokio::fs::create_dir(&project).await.unwrap();
        let project_text = project.to_str().unwrap();
        let store = ThreadStore::new(root.join("agent_threads"));
        let thread_id = create_test_thread(&store, project_text, None).await;
        let executable = std::env::current_exe().unwrap();

        let child = spawn_acp_terminal(
            executable.to_str().unwrap(),
            &["--list".to_owned()],
            "",
            project_text,
            &store,
            &thread_id,
            project_text,
            None,
            |cwd| {
                assert_eq!(cwd, project);
                let (send, receive) = oneshot::channel();
                send.send(MessageDialogResult::Custom(ALLOW_ACP_TERMINAL.into()))
                    .unwrap();
                Ok(receive)
            },
        )
        .await
        .expect("approved terminal command should spawn");

        let output = child.wait_with_output().await.unwrap();
        assert!(output.status.success());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn acp_terminal_rechecks_the_cwd_after_approval() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let project = root.join("project");
        let original = project.join("original");
        let changed = project.join("changed");
        tokio::fs::create_dir_all(&original).await.unwrap();
        tokio::fs::create_dir(&changed).await.unwrap();
        let alias = project.join("alias");
        std::os::unix::fs::symlink(&original, &alias).unwrap();
        let project_text = project.to_str().unwrap();
        let store = ThreadStore::new(root.join("agent_threads"));
        let thread_id = create_test_thread(&store, project_text, None).await;
        let executable = std::env::current_exe().unwrap();

        let result = spawn_acp_terminal(
            executable.to_str().unwrap(),
            &["--list".to_owned()],
            "alias",
            project_text,
            &store,
            &thread_id,
            project_text,
            None,
            |cwd| {
                assert_eq!(cwd, original);
                std::fs::remove_file(&alias).unwrap();
                std::os::unix::fs::symlink(&changed, &alias).unwrap();
                let (send, receive) = oneshot::channel();
                send.send(MessageDialogResult::Custom(ALLOW_ACP_TERMINAL.into()))
                    .unwrap();
                Ok(receive)
            },
        )
        .await;
        assert_eq!(result.unwrap_err(), "Terminal working directory changed");
    }

    #[test]
    fn previews_agy_replacement_in_edit_approval() {
        let input = json!({
            "Path": "/paper/main.tex",
            "Target": "Original text",
            "Replacement": "Revised text"
        });
        let tool_call = json!({"toolCallId": "edit-1", "kind": "edit"});
        assert_eq!(
            acp_approval_edit_preview(&tool_call, &input, "edit"),
            (
                Some("/paper/main.tex".into()),
                Some("--- before\nOriginal text\n+++ after\nRevised text".into())
            )
        );
        assert_eq!(
            acp_approval_edit_preview(&tool_call, &input, "execute"),
            (None, None)
        );
    }

    #[test]
    fn parses_acp_usage_update() {
        let u = json!({
            "sessionUpdate": "usage_update",
            "used": 14500,
            "size": 1000000,
            "cost": { "amount": 0.015, "currency": "USD" }
        });
        let snap = parse_acp_usage(&u).unwrap();
        assert_eq!(snap.context_used_tokens, 14500);
        assert_eq!(snap.context_window_tokens, Some(1000000));
        assert!((snap.total_cost_usd.unwrap() - 0.015).abs() < 0.0001);
    }

    #[test]
    fn status_only_acp_tool_update_keeps_attribution_evidence() {
        let started = parse_acp_tool_call(&json!({
            "toolCallId": "edit-1", "kind": "edit", "status": "in_progress",
            "content": [{"type": "diff", "path": "main.tex", "oldText": "old", "newText": "new"}]
        }))
        .unwrap();
        let update = json!({"toolCallId": "edit-1", "status": "completed"});
        let mut completed = parse_acp_tool_call(&update).unwrap();
        merge_acp_tool_update(&mut completed, &started, &update);
        let AgentPart::Tool {
            tool,
            status,
            input,
            ..
        } = completed
        else {
            panic!("Expected a tool part")
        };
        assert_eq!(tool, "edit");
        assert_eq!(status, "completed");
        assert_eq!(input["_orchestraDiffs"][0]["oldText"], "old");
        assert_eq!(input["_orchestraDiffs"][0]["newText"], "new");
    }

    #[test]
    fn parses_acp_tool_call_and_plan() {
        let tc = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc_1",
            "title": "Edit main.tex",
            "kind": "edit",
            "status": "completed",
            "locations": [{ "path": "main.tex", "line": 12 }],
            "content": [{ "type": "diff", "path": "main.tex", "oldText": "foo", "newText": "bar" }]
        });
        let part = parse_acp_tool_call(&tc).unwrap();
        match part {
            AgentPart::Tool {
                tool,
                status,
                file_path,
                diff,
                ..
            } => {
                assert_eq!(tool, "edit");
                assert_eq!(status, "completed");
                assert_eq!(file_path.as_deref(), Some("main.tex"));
                assert!(diff.unwrap().contains("+++ after"));
            }
            _ => panic!("expected tool"),
        }

        let pl = json!({
            "sessionUpdate": "plan",
            "entries": [
                { "content": "Read paper", "status": "completed", "priority": "high" },
                { "content": "Compile PDF", "status": "in_progress" }
            ]
        });
        let tasks = parse_acp_plan(&pl).unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0].status, "completed");
    }

    #[test]
    fn parses_agy_models_output() {
        let output = "\
Fetching models...
Available models:

gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)
gemini-4-hydrogen-high   Gemini 4 Hydrogen (High)
gemini-4-pro
Error: something else
";
        let models = parse_agy_models_output(output);
        assert_eq!(models.len(), 3);

        assert_eq!(models[0].id, "gemini-4-hydrogen-low");
        assert_eq!(models[0].name, "Gemini 4 Hydrogen (Low)");
        assert!(models[0].is_default);

        assert_eq!(models[1].id, "gemini-4-hydrogen-high");
        assert_eq!(models[1].name, "Gemini 4 Hydrogen (High)");
        assert!(!models[1].is_default);

        assert_eq!(models[2].id, "gemini-4-pro");
        assert_eq!(models[2].name, "gemini-4-pro");
        assert!(!models[2].is_default);
    }

    #[test]
    fn parses_opencode_and_grok_model_listings() {
        let opencode = "opencode/big-pickle\nanthropic/claude-sonnet-5-5\n";
        let models = parse_agy_models_output(opencode);
        assert_eq!(models.len(), 2);
        assert_eq!(models[1].id, "anthropic/claude-sonnet-5-5");

        let grok = "MODEL            DESCRIPTION\n* grok-build-0.1   Default coding model\n  grok-4.3         General\n";
        let models = parse_agy_models_output(grok);
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["grok-build-0.1", "grok-4.3"]
        );
    }
}
