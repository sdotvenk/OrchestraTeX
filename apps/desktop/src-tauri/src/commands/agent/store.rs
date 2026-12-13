use super::types::{
    now_millis, AgentMessage, AgentPart, AgentProviderId, AgentThread, InteractionMode,
    PendingInteraction, PlanTaskItem, RuntimeMode, ThreadLineageKind, ThreadSchedule,
    ThreadSummary, TokenUsageSnapshot,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tauri::Emitter;
use tokio::sync::Mutex;

#[derive(serde::Serialize, serde::Deserialize)]
pub(super) struct AuditEntry {
    pub parent: String,
    pub tool: String,
    pub message: AgentMessage,
    pub result: Option<Result<serde_json::Value, String>>,
}

pub struct ThreadStore {
    root_dir: PathBuf,
    app: Option<tauri::AppHandle>,
    /// Per-project in-memory cache of threads keyed by `project_storage_key(project_path)`.
    /// Avoids full-file disk reads/writes on high-frequency streaming deltas.
    cache: Mutex<HashMap<String, Vec<AgentThread>>>,
    disabled_threads: Mutex<HashMap<String, Vec<serde_json::Value>>>,
    io_lock: Mutex<()>,
}

impl ThreadStore {
    pub fn new(root_dir: PathBuf) -> Self {
        Self {
            root_dir,
            app: None,
            cache: Mutex::new(HashMap::new()),
            disabled_threads: Mutex::new(HashMap::new()),
            io_lock: Mutex::new(()),
        }
    }

    pub(super) fn with_app(root_dir: PathBuf, app: tauri::AppHandle) -> Self {
        Self {
            app: Some(app),
            ..Self::new(root_dir)
        }
    }

    fn project_file(&self, project_path: &str) -> PathBuf {
        self.root_dir
            .join(format!("{}.json", project_storage_key(project_path)))
    }

    fn audit_root(&self, project: &str) -> PathBuf {
        self.root_dir
            .join("orchestration")
            .join(project_storage_key(project))
    }

    pub(super) async fn begin_audit(
        &self,
        project: &str,
        root: &str,
        entry: &AuditEntry,
    ) -> Result<Option<AuditEntry>, String> {
        // The orchestration policy mutex serializes reservations for the project.
        let dir = self.audit_root(project).join(project_storage_key(root));
        for suffix in [".json", ".cancel.json"] {
            let path = dir.join(format!("{}{suffix}", entry.message.id));
            match tokio::fs::read(&path).await {
                Ok(raw) => {
                    return serde_json::from_slice(&raw)
                        .map(Some)
                        .map_err(|e| e.to_string())
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| e.to_string())?;
        let mut files = tokio::fs::read_dir(dir).await.map_err(|e| e.to_string())?;
        let mut work = 0;
        let mut controls = 0;
        while let Some(file) = files.next_entry().await.map_err(|e| e.to_string())? {
            let name = file.file_name();
            let name = name.to_string_lossy();
            if name.ends_with(".cancel.json") {
                controls += 1;
            } else if name.ends_with(".json") {
                work += 1;
            }
        }
        if (entry.tool == "cancel" && controls >= 16)
            || (entry.tool != "cancel" && work >= super::orchestration::MAX_ROOT_OPERATIONS)
        {
            return Err("This delegation tree has reached its lifetime operation limit.".into());
        }
        self.complete_audit(project, root, entry).await?;
        Ok(None)
    }

    pub(super) async fn complete_audit(
        &self,
        project: &str,
        root: &str,
        entry: &AuditEntry,
    ) -> Result<(), String> {
        let _io = self.io_lock.lock().await;
        let dir = self.audit_root(project).join(project_storage_key(root));
        let suffix = if entry.tool == "cancel" {
            ".cancel.json"
        } else {
            ".json"
        };
        let path = dir.join(format!("{}{suffix}", entry.message.id));
        let temp = dir.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut value = serde_json::to_value(entry).map_err(|e| e.to_string())?;
        super::orchestration_mcp::redact_values(&mut value);
        let bytes = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
        let written = async {
            use tokio::io::AsyncWriteExt;
            let mut file = tokio::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp)
                .await?;
            file.write_all(&bytes).await?;
            file.sync_all().await?;
            drop(file);
            tokio::fs::rename(&temp, path).await
        }
        .await;
        if let Err(error) = written {
            let _ = tokio::fs::remove_file(temp).await;
            return Err(error.to_string());
        }
        let key = project_storage_key(project);
        let mut cache = self.cache.lock().await;
        if let Some(thread) = cache
            .get_mut(&key)
            .and_then(|threads| threads.iter_mut().find(|t| t.summary.id == entry.parent))
        {
            upsert_audit_message(thread, entry.message.clone());
        }
        Ok(())
    }

    async fn load_audits(&self, project: &str, threads: &mut [AgentThread]) -> Result<(), String> {
        let mut roots = match tokio::fs::read_dir(self.audit_root(project)).await {
            Ok(roots) => roots,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        };
        let mut entries = Vec::new();
        while let Some(root) = roots.next_entry().await.map_err(|e| e.to_string())? {
            if !root.file_type().await.map_err(|e| e.to_string())?.is_dir() {
                continue;
            }
            let mut files = tokio::fs::read_dir(root.path())
                .await
                .map_err(|e| e.to_string())?;
            while let Some(file) = files.next_entry().await.map_err(|e| e.to_string())? {
                if !file.path().extension().is_some_and(|ext| ext == "json") {
                    continue;
                }
                let raw = tokio::fs::read(file.path())
                    .await
                    .map_err(|e| e.to_string())?;
                let entry =
                    serde_json::from_slice::<AuditEntry>(&raw).map_err(|e| e.to_string())?;
                entries.push(entry);
            }
        }
        entries.sort_by_key(|entry| entry.message.created_at);
        for mut entry in entries {
            if let Some(thread) = threads.iter_mut().find(|t| t.summary.id == entry.parent) {
                finish_abandoned_audit(&mut entry.message);
                upsert_audit_message(thread, entry.message);
            }
        }
        Ok(())
    }

    pub fn worktrees_dir(&self, project_path: &str) -> PathBuf {
        self.root_dir
            .join("worktrees")
            .join(project_storage_key(project_path))
    }

    pub(crate) fn workspace_root(
        &self,
        project: &str,
        thread: &ThreadSummary,
    ) -> Result<PathBuf, String> {
        let Some(workspace) = &thread.workspace_path else {
            return Ok(PathBuf::from(project));
        };
        let root = Path::new(workspace);
        let storage = dunce::canonicalize(self.worktrees_dir(project))
            .map_err(|_| "Thread worktree storage is unavailable")?;
        if root.parent() != Some(storage.as_path())
            || dunce::canonicalize(root).ok().as_deref() != Some(root)
        {
            return Err("Thread worktree is outside the approved project storage".into());
        }
        Ok(root.to_path_buf())
    }

    async fn read_all_from_disk(&self, project_path: &str) -> Result<Vec<AgentThread>, String> {
        let file = self.project_file(project_path);
        if !tokio::fs::try_exists(&file).await.unwrap_or(false) {
            return Ok(Vec::new());
        }
        let raw = tokio::fs::read_to_string(&file)
            .await
            .map_err(|e| format!("Failed to read thread store: {}", e))?;
        if raw.trim().is_empty() {
            return Ok(Vec::new());
        }
        let records: Vec<serde_json::Value> =
            serde_json::from_str(&raw).map_err(|e| format!("Failed to parse thread store: {e}"))?;
        let (disabled, visible): (Vec<_>, Vec<_>) = records.into_iter().partition(|record| {
            record
                .pointer("/summary/providerId")
                .and_then(|provider| {
                    serde_json::from_value::<AgentProviderId>(provider.clone()).ok()
                })
                .is_some_and(|provider| !provider.enabled())
        });
        self.disabled_threads
            .lock()
            .await
            .insert(project_storage_key(project_path), disabled);
        let mut threads: Vec<AgentThread> =
            serde_json::from_value(serde_json::Value::Array(visible))
                .map_err(|e| format!("Failed to parse thread store: {e}"))?;
        reset_abandoned_turns(&mut threads);
        self.load_audits(project_path, &mut threads).await?;
        Ok(threads)
    }

    async fn ensure_loaded_in_cache(
        &self,
        project_path: &str,
        cache: &mut HashMap<String, Vec<AgentThread>>,
    ) -> Result<String, String> {
        let key = project_storage_key(project_path);
        if !cache.contains_key(&key) {
            let loaded = self.read_all_from_disk(project_path).await?;
            cache.insert(key.clone(), loaded);
        }
        Ok(key)
    }

    async fn write_all_locked(
        &self,
        project_path: &str,
        threads: &[AgentThread],
    ) -> Result<(), String> {
        tokio::fs::create_dir_all(&self.root_dir)
            .await
            .map_err(|e| format!("Failed to create thread store dir: {}", e))?;
        let file = self.project_file(project_path);
        let tmp = self.root_dir.join(format!(
            "{}.{}.tmp",
            project_storage_key(project_path),
            uuid::Uuid::new_v4()
        ));
        // Compact JSON serialization is significantly faster and smaller than pretty JSON
        // when threads contain long transcripts or image attachments.
        let mut value = serde_json::to_value(threads)
            .map_err(|e| format!("Failed to serialize threads: {e}"))?;
        super::orchestration_mcp::redact_values(&mut value);
        let serde_json::Value::Array(mut records) = value else {
            return Err("Expected a thread record list.".into());
        };
        if let Some(disabled) = self
            .disabled_threads
            .lock()
            .await
            .get(&project_storage_key(project_path))
        {
            records.extend(disabled.iter().cloned());
        }
        let json = serde_json::to_vec(&records)
            .map_err(|e| format!("Failed to serialize threads: {e}"))?;
        tokio::fs::write(&tmp, json)
            .await
            .map_err(|e| format!("Failed to write temp thread store: {}", e))?;
        tokio::fs::rename(&tmp, &file)
            .await
            .map_err(|e| format!("Failed to commit thread store: {}", e))?;
        Ok(())
    }

    pub async fn list_threads(&self, project_path: &str) -> Result<Vec<ThreadSummary>, String> {
        let mut cache = self.cache.lock().await;
        let key = self
            .ensure_loaded_in_cache(project_path, &mut cache)
            .await?;
        let threads = cache.get(&key).map(|v| v.as_slice()).unwrap_or(&[]);
        let mut summaries: Vec<ThreadSummary> = threads.iter().map(|t| t.summary.clone()).collect();
        summaries.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.updated_at.cmp(&a.updated_at))
        });
        Ok(summaries)
    }

    pub(super) async fn search_messages(
        &self,
        project_path: &str,
        query: &str,
        include_archived: bool,
    ) -> Result<MessageSearchResults, String> {
        if query.len() > 1024 || query.trim().is_empty() {
            return Err("Enter a search of up to 1,024 bytes.".into());
        }
        let mut cache = self.cache.lock().await;
        let key = self
            .ensure_loaded_in_cache(project_path, &mut cache)
            .await?;
        let threads = cache.get(&key).map(Vec::as_slice).unwrap_or_default();
        let query: String = query.trim().chars().flat_map(char::to_lowercase).collect();
        Ok(search_transcripts(
            threads,
            project_path,
            &query,
            include_archived,
        ))
    }

    pub async fn get_thread(
        &self,
        project_path: &str,
        thread_id: &str,
    ) -> Result<Option<AgentThread>, String> {
        let mut cache = self.cache.lock().await;
        let key = self
            .ensure_loaded_in_cache(project_path, &mut cache)
            .await?;
        Ok(cache
            .get(&key)
            .and_then(|threads| threads.iter().find(|t| t.summary.id == thread_id).cloned()))
    }

    pub(crate) async fn get_thread_summary(
        &self,
        project: &str,
        thread: &str,
    ) -> Result<Option<ThreadSummary>, String> {
        let mut cache = self.cache.lock().await;
        let key = self.ensure_loaded_in_cache(project, &mut cache).await?;
        Ok(cache
            .get(&key)
            .and_then(|threads| threads.iter().find(|entry| entry.summary.id == thread))
            .map(|entry| entry.summary.clone()))
    }

    pub(super) async fn get_thread_status(
        &self,
        project: &str,
        id: &str,
    ) -> Result<Option<(ThreadSummary, Option<&'static str>)>, String> {
        let mut cache = self.cache.lock().await;
        let key = self.ensure_loaded_in_cache(project, &mut cache).await?;
        Ok(cache
            .get(&key)
            .and_then(|threads| threads.iter().find(|t| t.summary.id == id))
            .map(|thread| {
                (
                    thread.summary.clone(),
                    thread
                        .pending_interaction
                        .as_ref()
                        .map(super::orchestration::pending_kind),
                )
            }))
    }

    pub(super) async fn active_turn_id(
        &self,
        project: &str,
        id: &str,
    ) -> Result<Option<String>, String> {
        let mut cache = self.cache.lock().await;
        let key = self.ensure_loaded_in_cache(project, &mut cache).await?;
        Ok(cache
            .get(&key)
            .and_then(|threads| {
                threads.iter().find(|t| {
                    t.summary.id == id && super::orchestration::is_active(&t.summary.status)
                })
            })
            .and_then(|thread| {
                thread.messages.iter().rev().find(|message| {
                    message.role == "user" && message.display_label.as_deref() != Some("Steer")
                })
            })
            .map(|message| message.id.clone()))
    }

    pub async fn get_thread_model(&self, project_path: &str, thread_id: &str) -> Option<String> {
        let mut cache = self.cache.lock().await;
        let key = self
            .ensure_loaded_in_cache(project_path, &mut cache)
            .await
            .ok()?;
        cache
            .get(&key)?
            .iter()
            .find(|thread| thread.summary.id == thread_id)?
            .summary
            .model
            .clone()
    }

    #[allow(dead_code)]
    pub async fn find_thread_anywhere(
        &self,
        thread_id: &str,
    ) -> Result<Option<AgentThread>, String> {
        {
            let cache = self.cache.lock().await;
            for threads in cache.values() {
                if let Some(found) = threads.iter().find(|t| t.summary.id == thread_id) {
                    return Ok(Some(found.clone()));
                }
            }
        }
        let _guard = self.io_lock.lock().await;
        if !tokio::fs::try_exists(&self.root_dir).await.unwrap_or(false) {
            return Ok(None);
        }
        let mut entries = tokio::fs::read_dir(&self.root_dir)
            .await
            .map_err(|e| e.to_string())?;
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = tokio::fs::read_to_string(&path).await {
                if let Ok(threads) = serde_json::from_str::<Vec<AgentThread>>(&raw) {
                    if let Some(found) = threads
                        .into_iter()
                        .find(|t| t.summary.id == thread_id && t.summary.provider_id.enabled())
                    {
                        return Ok(Some(found));
                    }
                }
            }
        }
        Ok(None)
    }

    pub async fn save_thread(&self, thread: AgentThread) -> Result<(), String> {
        thread.summary.provider_id.require_enabled()?;
        let _guard = self.io_lock.lock().await;
        let project_path = thread.summary.project_path.clone();
        let snapshot = {
            let mut cache = self.cache.lock().await;
            let key = self
                .ensure_loaded_in_cache(&project_path, &mut cache)
                .await?;
            let threads = cache.entry(key).or_default();
            if let Some(existing) = threads
                .iter_mut()
                .find(|t| t.summary.id == thread.summary.id)
            {
                *existing = thread;
            } else {
                threads.push(thread);
            }
            threads.clone()
        };
        self.write_all_locked(&project_path, &snapshot).await
    }

    /// Mutates a thread in memory ONLY (zero disk I/O).
    /// Intended for high-frequency streaming deltas (`PartDelta`) that are flushed on turn/item completion.
    pub async fn mutate_thread_memory<F>(
        &self,
        project_path: &str,
        thread_id: &str,
        mutator: F,
    ) -> Result<(), String>
    where
        F: FnOnce(&mut AgentThread),
    {
        let mut cache = self.cache.lock().await;
        let key = self
            .ensure_loaded_in_cache(project_path, &mut cache)
            .await?;
        if let Some(target) = cache
            .get_mut(&key)
            .and_then(|threads| threads.iter_mut().find(|t| t.summary.id == thread_id))
        {
            mutator(target);
            target.summary.updated_at = now_millis();
            target.summary.message_count = target.messages.len();
        }
        Ok(())
    }

    /// Flushes a project's cached threads to disk atomically.
    #[allow(dead_code)]
    pub async fn flush_project(&self, project_path: &str) -> Result<(), String> {
        let _guard = self.io_lock.lock().await;
        let snapshot = {
            let cache = self.cache.lock().await;
            let key = project_storage_key(project_path);
            cache.get(&key).cloned()
        };
        if let Some(threads) = snapshot {
            self.write_all_locked(project_path, &threads).await?;
        }
        Ok(())
    }

    pub async fn mutate_thread<F>(
        &self,
        project_path: &str,
        thread_id: &str,
        mutator: F,
    ) -> Result<Option<AgentThread>, String>
    where
        F: FnOnce(&mut AgentThread),
    {
        let _guard = self.io_lock.lock().await;
        let (cloned, snapshot, completed_turn_id) = {
            let mut cache = self.cache.lock().await;
            let key = self
                .ensure_loaded_in_cache(project_path, &mut cache)
                .await?;
            let Some(threads) = cache.get_mut(&key) else {
                return Ok(None);
            };
            let Some(target) = threads.iter_mut().find(|t| t.summary.id == thread_id) else {
                return Ok(None);
            };
            let was_active = matches!(target.summary.status.as_str(), "running" | "waiting_input");
            mutator(target);
            target.summary.updated_at = now_millis();
            target.summary.message_count = target.messages.len();
            let is_terminal = matches!(target.summary.status.as_str(), "idle" | "error");
            let completed_turn_id = (was_active && is_terminal)
                .then(|| {
                    target
                        .messages
                        .iter()
                        .rev()
                        .find(|message| message.role == "user")
                })
                .flatten()
                .map(|message| message.id.clone());
            (target.clone(), threads.clone(), completed_turn_id)
        };
        self.write_all_locked(project_path, &snapshot).await?;
        if let Some(id) = completed_turn_id {
            super::capture_turn_checkpoint(&cloned.summary, &id, "after").await;
            if let Some(app) = self
                .app
                .as_ref()
                .filter(|_| cloned.summary.provider_id.enabled())
            {
                let _ = app.emit_to(
                    "main",
                    "agent-turn-build-ready",
                    serde_json::json!({
                        "projectPath": project_path,
                        "threadId": thread_id,
                        "messageId": id,
                    }),
                );
            }
        }
        Ok(Some(cloned))
    }

    pub async fn delete_thread(&self, project_path: &str, thread_id: &str) -> Result<(), String> {
        let _guard = self.io_lock.lock().await;
        let snapshot = {
            let mut cache = self.cache.lock().await;
            let key = self
                .ensure_loaded_in_cache(project_path, &mut cache)
                .await?;
            let threads = cache.entry(key).or_default();
            threads.retain(|t| t.summary.id != thread_id);
            for entry in threads.iter_mut() {
                if entry.summary.lineage_kind == Some(ThreadLineageKind::Delegate)
                    && entry.summary.parent_thread_id.as_deref() == Some(thread_id)
                {
                    entry.summary.parent_thread_id = None;
                    entry.summary.lineage_kind = None;
                }
            }
            threads.clone()
        };
        self.write_all_locked(project_path, &snapshot).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_thread(
        &self,
        project_path: String,
        provider_id: AgentProviderId,
        model: Option<String>,
        reasoning_effort: Option<String>,
        interaction_mode: InteractionMode,
        runtime_mode: RuntimeMode,
        title: Option<String>,
    ) -> Result<AgentThread, String> {
        self.create_thread_with_parent(
            project_path,
            provider_id,
            model,
            reasoning_effort,
            interaction_mode,
            runtime_mode,
            title,
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn create_thread_with_parent(
        &self,
        project_path: String,
        provider_id: AgentProviderId,
        model: Option<String>,
        reasoning_effort: Option<String>,
        interaction_mode: InteractionMode,
        runtime_mode: RuntimeMode,
        title: Option<String>,
        parent: Option<&ThreadSummary>,
    ) -> Result<AgentThread, String> {
        self.create_thread_with_status(
            project_path,
            provider_id,
            model,
            reasoning_effort,
            interaction_mode,
            runtime_mode,
            title,
            parent,
            "idle",
            None,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn create_thread_with_status(
        &self,
        project_path: String,
        provider_id: AgentProviderId,
        model: Option<String>,
        reasoning_effort: Option<String>,
        interaction_mode: InteractionMode,
        runtime_mode: RuntimeMode,
        title: Option<String>,
        parent: Option<&ThreadSummary>,
        status: &str,
        id: Option<uuid::Uuid>,
    ) -> Result<AgentThread, String> {
        let now = now_millis();
        let thread = AgentThread {
            full_access_approved: runtime_mode == RuntimeMode::FullAccess,
            summary: ThreadSummary {
                id: id.unwrap_or_else(uuid::Uuid::new_v4).to_string(),
                project_path,
                title: title.unwrap_or_else(|| "New Chat".to_string()),
                provider_id,
                provider_session_id: None,
                model,
                reasoning_effort,
                interaction_mode,
                runtime_mode,
                pinned: false,
                archived: false,
                created_at: now,
                updated_at: now,
                message_count: 0,
                last_preview: None,
                status: status.into(),
                allow_agent_delegation: false,
                last_turn_cancelled: false,
                queued_agent_turns: 0,
                agent_delegation_supported: None,
                workspace_path: parent.and_then(|parent| parent.workspace_path.clone()),
                workspace_branch: parent.and_then(|parent| parent.workspace_branch.clone()),
                parent_thread_id: parent.map(|parent| parent.id.clone()),
                lineage_kind: parent.map(|_| ThreadLineageKind::Delegate),
                schedule: None,
            },
            messages: Vec::new(),
            usage: None,
            tasks: Vec::new(),
            pending_interaction: None,
        };
        self.save_thread(thread.clone()).await?;
        Ok(thread)
    }

    /// Atomically claims all due, non-overlapping schedules for `project_path`.
    /// Repeating schedules advance `run_at` to `now_ms + interval`; one-shot schedules are cleared.
    pub async fn claim_due_schedules(
        &self,
        project_path: &str,
        now_ms: i64,
    ) -> Result<Vec<(String, ThreadSchedule)>, String> {
        let _guard = self.io_lock.lock().await;
        let (claimed, snapshot) = {
            let mut cache = self.cache.lock().await;
            let key = self
                .ensure_loaded_in_cache(project_path, &mut cache)
                .await?;
            let threads = cache.entry(key).or_default();
            let mut claimed = Vec::new();
            for t in threads.iter_mut() {
                if t.summary.archived || super::orchestration::is_active(&t.summary.status) {
                    continue;
                }
                let Some(sched) = t.summary.schedule.as_mut() else {
                    continue;
                };
                if sched.run_at > now_ms {
                    continue;
                }
                let claimed_sched = sched.clone();
                if let Some(interval) = sched.repeat_interval_ms.filter(|&ms| ms > 0) {
                    sched.run_at = now_ms.saturating_add(interval);
                    sched.last_run_at = Some(now_ms);
                } else {
                    t.summary.schedule = None;
                }
                t.summary.updated_at = now_ms;
                claimed.push((t.summary.id.clone(), claimed_sched));
            }
            let snapshot = if claimed.is_empty() {
                None
            } else {
                Some(threads.clone())
            };
            (claimed, snapshot)
        };
        if let Some(snapshot) = snapshot {
            self.write_all_locked(project_path, &snapshot).await?;
        }
        Ok(claimed)
    }

    pub fn append_message_to_thread(thread: &mut AgentThread, message: AgentMessage) {
        let display_preview = message
            .display_text
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(preview) = display_preview.or_else(|| {
            message.parts.iter().find_map(|p| match p {
                AgentPart::Text { text, .. } if !text.trim().is_empty() => Some(text.trim()),
                _ => None,
            })
        }) {
            let truncated: String = preview.chars().take(100).collect();
            thread.summary.last_preview = Some(truncated);
            if thread.summary.title == "New Chat" && message.role == "user" {
                let title_text: String = preview
                    .lines()
                    .next()
                    .unwrap_or(preview)
                    .chars()
                    .take(48)
                    .collect();
                if !title_text.is_empty() {
                    thread.summary.title = title_text;
                }
            }
        }
        thread.messages.push(message);
        thread.summary.message_count = thread.messages.len();
        thread.summary.updated_at = now_millis();
    }

    pub fn upsert_part_in_thread(thread: &mut AgentThread, message_id: &str, part: AgentPart) {
        if let Some(msg) = thread.messages.iter_mut().find(|m| m.id == message_id) {
            if let Some(existing) = msg.parts.iter_mut().find(|p| p.id() == part.id()) {
                *existing = part;
            } else {
                msg.parts.push(part);
            }
        }
    }

    pub fn append_delta_in_thread(
        thread: &mut AgentThread,
        message_id: &str,
        part_id: &str,
        part_type: &str,
        delta: &str,
    ) {
        let Some(msg) = thread.messages.iter_mut().find(|m| m.id == message_id) else {
            return;
        };

        if let Some(existing) = msg.parts.iter_mut().find(|p| p.id() == part_id) {
            match (existing, part_type) {
                (AgentPart::Text { text, .. }, "text") => text.push_str(delta),
                (AgentPart::Reasoning { text, .. }, "reasoning") => text.push_str(delta),
                (AgentPart::Tool { output, .. }, "tool_output") => {
                    let buf = output.get_or_insert_with(String::new);
                    buf.push_str(delta);
                }
                _ => {}
            }
            return;
        }

        match part_type {
            "text" => msg.parts.push(AgentPart::Text {
                id: part_id.to_string(),
                text: delta.to_string(),
            }),
            "reasoning" => msg.parts.push(AgentPart::Reasoning {
                id: part_id.to_string(),
                text: delta.to_string(),
            }),
            _ => {}
        }
    }

    pub fn set_usage(thread: &mut AgentThread, usage: TokenUsageSnapshot) {
        thread.usage = Some(usage);
    }

    pub fn set_tasks(thread: &mut AgentThread, tasks: Vec<PlanTaskItem>) {
        thread.tasks = tasks;
    }

    pub fn set_pending_interaction(
        thread: &mut AgentThread,
        interaction: Option<PendingInteraction>,
    ) {
        thread.pending_interaction = interaction;
    }
}

const SEARCH_MAX_RESULTS: usize = 30;
const SEARCH_MAX_ITEMS: usize = 20_000;
const SEARCH_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchResults {
    hits: Vec<MessageSearchHit>,
    limited: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageSearchHit {
    thread_id: String,
    message_id: String,
    snippet: String,
}

fn matching_snippet(text: &str, query: &str) -> Option<String> {
    // Fold per character so the lowercase byte offset can be mapped back to the source.
    let folded: String = text.chars().flat_map(char::to_lowercase).collect();
    let offset = folded.find(query)?;
    let mut folded_offset = 0;
    let mut start = 0;
    for (index, ch) in text.char_indices() {
        folded_offset += ch.to_lowercase().map(char::len_utf8).sum::<usize>();
        if folded_offset > offset {
            start = index;
            break;
        }
    }
    let context = text[..start]
        .char_indices()
        .rev()
        .nth(23)
        .map_or(0, |(i, _)| i);
    let end = text[start..]
        .char_indices()
        .nth(110)
        .map_or(text.len(), |(i, _)| start + i);
    let snippet = text[context..end]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    Some(format!(
        "{}{snippet}{}",
        if context > 0 { "…" } else { "" },
        if end < text.len() { "…" } else { "" }
    ))
}

fn search_transcripts(
    threads: &[AgentThread],
    project: &str,
    query: &str,
    include_archived: bool,
) -> MessageSearchResults {
    let mut hits = Vec::new();
    let mut items = SEARCH_MAX_ITEMS;
    let mut bytes = SEARCH_MAX_BYTES;
    let mut limited = false;
    'threads: for thread in threads.iter().rev() {
        if items == 0 {
            limited = true;
            break;
        }
        items -= 1;
        let summary = &thread.summary;
        if summary.project_path != project
            || !summary.provider_id.enabled()
            || (summary.archived && !include_archived)
        {
            continue;
        }
        for message in thread.messages.iter().rev() {
            if items == 0 {
                limited = true;
                break 'threads;
            }
            items -= 1;
            // User-facing prompt summaries take the place of generated prompt text.
            let display = message
                .display_text
                .as_deref()
                .filter(|_| message.role == "user");
            let parts = message.parts.iter().map(|part| match part {
                AgentPart::Text { text, .. } => (Some(text.as_str()), false),
                _ => (None, false),
            });
            let fields = display
                .into_iter()
                .map(|text| (Some(text), true))
                .chain(parts);
            for (field, is_display) in fields {
                if items == 0 || bytes == 0 {
                    limited = true;
                    break 'threads;
                }
                items -= 1;
                let Some(text) = field else { continue };
                let mut end = text.len().min(bytes);
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                bytes -= end;
                let truncated = end < text.len();
                let scanned = &text[..end];
                let snippet = matching_snippet(scanned, query);
                let matched = snippet.is_some();
                if let Some(snippet) = snippet {
                    if hits.len() == SEARCH_MAX_RESULTS {
                        limited = true;
                        break 'threads;
                    }
                    hits.push(MessageSearchHit {
                        thread_id: summary.id.clone(),
                        message_id: message.id.clone(),
                        snippet,
                    });
                }
                if truncated {
                    limited = true;
                    break 'threads;
                }
                if matched || (is_display && !scanned.trim().is_empty()) {
                    break;
                }
            }
        }
    }
    MessageSearchResults { hits, limited }
}

fn upsert_audit_message(thread: &mut AgentThread, message: AgentMessage) {
    if let Some(current) = thread
        .messages
        .iter_mut()
        .find(|existing| existing.id == message.id && existing.role == "tool")
    {
        *current = message;
    } else {
        let at = thread
            .messages
            .partition_point(|existing| existing.created_at <= message.created_at);
        thread.messages.insert(at, message);
    }
    thread.summary.message_count = thread.messages.len();
}

fn finish_abandoned_audit(message: &mut AgentMessage) {
    if message.role != "tool" || message.display_label.as_deref() != Some("Agent orchestration") {
        return;
    }
    for part in &mut message.parts {
        if let AgentPart::Tool {
            tool,
            status,
            error,
            orchestration_audit,
            ..
        } = part
        {
            if tool.starts_with("delegation.") {
                *orchestration_audit = true;
                if status == "running" {
                    *status = "error".into();
                    *error = Some("Interrupted. The operation outcome is unknown.".into());
                    message.completed_at = Some(now_millis());
                }
            }
        }
    }
}

fn reset_abandoned_turns(threads: &mut [AgentThread]) {
    for thread in threads {
        thread.messages.iter_mut().for_each(finish_abandoned_audit);
        thread.summary.queued_agent_turns = 0;
        if thread.summary.runtime_mode == RuntimeMode::FullAccess && !thread.full_access_approved {
            thread.summary.runtime_mode = RuntimeMode::ApprovalRequired;
            thread.summary.provider_session_id = None;
        }
        if super::orchestration::is_active(&thread.summary.status) {
            thread.summary.status = "error".into();
            thread.pending_interaction = None;
        }
    }
}

pub fn project_storage_key(project_path: &str) -> String {
    let normalized = project_path
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in normalized.as_bytes() {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let base = Path::new(&normalized)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("project");
    let safe_base: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .take(24)
        .collect();
    format!("{}_{:016x}", safe_base, hash)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[tokio::test]
    async fn transcript_search_uses_only_the_open_project_and_optional_archives() {
        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().into());
        for (project, archived) in [("/demo", false), ("/demo", true), ("/other", false)] {
            let mut thread = store
                .create_thread(
                    project.into(),
                    AgentProviderId::Codex,
                    None,
                    None,
                    InteractionMode::Default,
                    RuntimeMode::AutoAcceptEdits,
                    None,
                )
                .await
                .unwrap();
            thread.summary.archived = archived;
            thread
                .messages
                .push(search_message("visible", "Café results"));
            store.save_thread(thread).await.unwrap();
        }
        let results = store
            .search_messages("/demo", " CAFÉ ", false)
            .await
            .unwrap();
        assert_eq!(results.hits.len(), 1);
        assert_eq!(results.hits[0].snippet, "Café results");
        assert_eq!(results.hits[0].message_id, "visible");
        let mut disabled = store
            .get_thread("/demo", &results.hits[0].thread_id)
            .await
            .unwrap()
            .unwrap();
        disabled.summary.provider_id = AgentProviderId::Antigravity;
        assert!(search_transcripts(&[disabled], "/demo", "café", true)
            .hits
            .is_empty());
        assert_eq!(
            store
                .search_messages("/demo", "café", true)
                .await
                .unwrap()
                .hits
                .len(),
            2
        );
        assert!(store.search_messages("/demo", " ", false).await.is_err());
        assert!(store
            .search_messages("/demo", &"x".repeat(1025), false)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn transcript_search_bounds_results_and_scan_work() {
        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().into());
        let mut thread = store
            .create_thread(
                "/demo".into(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                None,
            )
            .await
            .unwrap();
        thread.messages = (0..=SEARCH_MAX_RESULTS)
            .map(|i| search_message(&i.to_string(), "needle"))
            .collect();
        let results = search_transcripts(std::slice::from_ref(&thread), "/demo", "needle", false);
        assert_eq!(results.hits.len(), SEARCH_MAX_RESULTS);
        assert!(results.limited);

        thread.messages = vec![
            search_message("old", "needle"),
            search_message("large", &"é".repeat(SEARCH_MAX_BYTES / 2 + 1)),
        ];
        let results = search_transcripts(std::slice::from_ref(&thread), "/demo", "needle", false);
        assert!(results.hits.is_empty() && results.limited);

        thread.messages.pop();
        thread
            .messages
            .resize(SEARCH_MAX_ITEMS, search_message("recent", ""));
        let results = search_transcripts(&[thread], "/demo", "needle", false);
        assert!(results.hits.is_empty() && results.limited);
    }

    fn search_message(id: &str, text: &str) -> AgentMessage {
        AgentMessage {
            id: id.into(),
            role: "assistant".into(),
            created_at: 0,
            completed_at: None,
            provider_id: None,
            model: None,
            parts: vec![AgentPart::Text {
                id: "text".into(),
                text: text.into(),
            }],
            changed_files: vec![],
            error: None,
            display_text: None,
            display_label: None,
        }
    }

    #[tokio::test]
    async fn disabled_provider_threads_remain_in_storage_without_resuming_or_scheduling() {
        let dir = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(dir.path().into());
        let project = "/paper";
        let enabled = store
            .create_thread(
                project.into(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                None,
            )
            .await
            .unwrap();
        let mut legacy = serde_json::to_value(&enabled).unwrap();
        legacy["summary"]["id"] = serde_json::json!("legacy-acp");
        legacy["summary"]["providerId"] = serde_json::json!("custom-acp");
        legacy["summary"]["status"] = serde_json::json!("running");
        legacy["summary"]["schedule"] = serde_json::json!({"runAt":0,"prompt":"Review citations"});
        legacy["legacyField"] = serde_json::json!("must survive intact");
        let path = store.project_file(project);
        tokio::fs::write(
            &path,
            serde_json::to_vec(&[serde_json::to_value(&enabled).unwrap(), legacy.clone()]).unwrap(),
        )
        .await
        .unwrap();

        let store = ThreadStore::new(dir.path().into());
        assert_eq!(store.list_threads(project).await.unwrap().len(), 1);
        assert!(store
            .get_thread(project, "legacy-acp")
            .await
            .unwrap()
            .is_none());
        assert!(store
            .claim_due_schedules(project, 1)
            .await
            .unwrap()
            .is_empty());
        assert!(store
            .create_thread(
                project.into(),
                AgentProviderId::Antigravity,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                None
            )
            .await
            .is_err());
        store
            .mutate_thread(project, &enabled.summary.id, |thread| {
                thread.summary.pinned = true
            })
            .await
            .unwrap();
        let saved: Vec<serde_json::Value> =
            serde_json::from_slice(&tokio::fs::read(path).await.unwrap()).unwrap();
        assert!(saved.contains(&legacy));
    }

    #[tokio::test]
    async fn new_legacy_and_scheduled_threads_require_delegation_opt_in() {
        let dir = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(dir.path().into());
        let thread = store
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
        assert!(!thread.summary.allow_agent_delegation);
        let mut legacy = serde_json::to_value(&thread.summary).unwrap();
        let fields = legacy.as_object_mut().unwrap();
        fields.remove("delegationOptIn");
        fields.insert("allowAgentDelegation".into(), serde_json::json!(true));
        fields.insert(
            "schedule".into(),
            serde_json::json!({
                "prompt": "Review citations", "runAt": 10
            }),
        );
        let migrated = serde_json::from_value::<ThreadSummary>(legacy).unwrap();
        assert!(!migrated.allow_agent_delegation);
        assert!(migrated.schedule.is_some());
    }

    #[tokio::test]
    async fn loading_a_legacy_full_access_thread_requires_reapproval() {
        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/paper";
        let thread = store
            .create_thread(
                project.into(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::FullAccess,
                None,
            )
            .await
            .unwrap();
        let mut legacy = serde_json::to_value(thread).unwrap();
        legacy.as_object_mut().unwrap().remove("fullAccessApproved");
        let mut legacy: AgentThread = serde_json::from_value(legacy).unwrap();
        legacy.summary.provider_session_id = Some("old-session".into());
        reset_abandoned_turns(std::slice::from_mut(&mut legacy));
        assert_eq!(legacy.summary.runtime_mode, RuntimeMode::ApprovalRequired);
        assert_eq!(legacy.summary.provider_session_id, None);
    }

    #[tokio::test]
    async fn an_abandoned_turn_does_not_keep_its_checkout_busy_after_restart() {
        let dir = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/paper";
        let thread = store
            .create_thread(
                project.into(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                None,
            )
            .await
            .unwrap();
        store
            .mutate_thread(project, &thread.summary.id, |thread| {
                thread.summary.status = "running".into();
            })
            .await
            .unwrap();
        let restored = ThreadStore::new(dir.path().to_path_buf())
            .get_thread(project, &thread.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(restored.summary.status, "error");
    }

    #[tokio::test]
    async fn lists_legacy_ide_and_chat_threads_together_with_their_history() {
        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/tmp/shared-paper";
        let parent = store
            .create_thread(
                project.into(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                Some("Parent".into()),
            )
            .await
            .unwrap();
        let child = store
            .create_thread_with_parent(
                project.into(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                Some("Child".into()),
                Some(&parent.summary),
            )
            .await
            .unwrap();
        let child = store
            .mutate_thread(project, &child.summary.id, |thread| {
                ThreadStore::append_message_to_thread(
                    thread,
                    serde_json::from_value(serde_json::json!({
                        "id": "legacy-turn", "role": "user", "createdAt": 1000, "changedFiles": [],
                        "parts": [{"id": "legacy-text", "type": "text", "text": "Check citations"}]
                    }))
                    .unwrap(),
                );
            })
            .await
            .unwrap()
            .unwrap();

        let expected_parent = serde_json::to_value(&parent).unwrap();
        let expected_child = serde_json::to_value(&child).unwrap();
        let mut legacy = [expected_parent.clone(), expected_child.clone()];
        legacy[0]["summary"]["mode"] = serde_json::json!("ide");
        legacy[1]["summary"]["mode"] = serde_json::json!("chat");
        tokio::fs::write(
            store.project_file(project),
            serde_json::to_vec(&legacy).unwrap(),
        )
        .await
        .unwrap();

        let migrated = ThreadStore::new(dir.path().to_path_buf());
        let listed = migrated.list_threads(project).await.unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed.iter().any(|thread| thread.id == parent.summary.id));
        assert!(listed.iter().any(|thread| {
            thread.id == child.summary.id
                && thread.parent_thread_id.as_deref() == Some(parent.summary.id.as_str())
        }));
        let loaded = migrated
            .get_thread(project, &child.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::to_value(&loaded).unwrap(), expected_child);

        migrated.save_thread(loaded).await.unwrap();
        let persisted: Vec<serde_json::Value> = serde_json::from_slice(
            &tokio::fs::read(migrated.project_file(project))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(persisted.len(), 2);
        assert!(persisted.contains(&expected_parent));
        assert!(persisted.contains(&expected_child));
    }

    #[tokio::test]
    async fn thread_store_crud_roundtrip() {
        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/tmp/my-paper";

        let created = store
            .create_thread(
                project.to_string(),
                AgentProviderId::Claude,
                Some("opus".to_string()),
                Some("high".to_string()),
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                None,
            )
            .await
            .unwrap();

        let list = store.list_threads(project).await.unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, created.summary.id);
        assert_eq!(list[0].title, "New Chat");

        store
            .mutate_thread(project, &created.summary.id, |t| {
                ThreadStore::append_message_to_thread(
                    t,
                    AgentMessage {
                        id: "m1".to_string(),
                        role: "user".to_string(),
                        created_at: 1000,
                        completed_at: Some(1000),
                        provider_id: None,
                        model: None,
                        parts: vec![AgentPart::Text {
                            id: "p1".to_string(),
                            text: "Fix abstract wording".to_string(),
                        }],
                        changed_files: vec![],
                        error: None,
                        display_text: None,
                        display_label: None,
                    },
                );
            })
            .await
            .unwrap();

        let loaded = store
            .get_thread(project, &created.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.summary.title, "Fix abstract wording");
        assert_eq!(loaded.messages.len(), 1);

        store
            .delete_thread(project, &created.summary.id)
            .await
            .unwrap();
        assert!(store.list_threads(project).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn thread_store_memory_mutation_and_flush_roundtrip() {
        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/tmp/my-streaming-paper";

        let created = store
            .create_thread(
                project.to_string(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                None,
            )
            .await
            .unwrap();

        store
            .mutate_thread_memory(project, &created.summary.id, |t| {
                ThreadStore::append_message_to_thread(
                    t,
                    AgentMessage {
                        id: "a1".to_string(),
                        role: "assistant".to_string(),
                        created_at: 2000,
                        completed_at: None,
                        provider_id: Some(AgentProviderId::Codex),
                        model: None,
                        parts: Vec::new(),
                        changed_files: Vec::new(),
                        error: None,
                        display_text: None,
                        display_label: None,
                    },
                );
                ThreadStore::append_delta_in_thread(t, "a1", "p1", "text", "Hello ");
                ThreadStore::append_delta_in_thread(t, "a1", "p1", "text", "LaTeX");
            })
            .await
            .unwrap();

        // Visible immediately in memory
        let mem = store
            .get_thread(project, &created.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mem.messages.len(), 1);
        match &mem.messages[0].parts[0] {
            AgentPart::Text { text, .. } => assert_eq!(text, "Hello LaTeX"),
            _ => panic!("expected text part"),
        }

        // Persisted after flush and readable by a fresh ThreadStore instance
        store.flush_project(project).await.unwrap();
        let reopened = ThreadStore::new(dir.path().to_path_buf());
        let loaded = reopened
            .get_thread(project, &created.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(loaded.messages.len(), 1);
        match &loaded.messages[0].parts[0] {
            AgentPart::Text { text, .. } => assert_eq!(text, "Hello LaTeX"),
            _ => panic!("expected text part after reload"),
        }
    }

    #[tokio::test]
    async fn child_thread_and_schedule_edge_cases() {
        let dir = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/tmp/orch-schedule-test";

        let mut parent = store
            .create_thread(
                project.to_string(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                Some("Parent".to_string()),
            )
            .await
            .unwrap();
        assert_eq!(parent.summary.parent_thread_id, None);
        assert_eq!(parent.summary.lineage_kind, None);
        assert_eq!(parent.summary.schedule, None);

        let storage = store.worktrees_dir(project);
        let checkout = storage.join(&parent.summary.id);
        std::fs::create_dir_all(&checkout).unwrap();
        parent.summary.workspace_path =
            Some(dunce::canonicalize(checkout).unwrap().display().to_string());
        parent.summary.workspace_branch = Some("thread-branch".into());

        let child = store
            .create_thread_with_parent(
                project.to_string(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                Some("Child".to_string()),
                Some(&parent.summary),
            )
            .await
            .unwrap();
        assert_eq!(
            child.summary.parent_thread_id.as_deref(),
            Some(parent.summary.id.as_str())
        );

        assert_eq!(
            child.summary.lineage_kind,
            Some(ThreadLineageKind::Delegate)
        );
        assert_eq!(child.summary.workspace_path, parent.summary.workspace_path);
        assert_eq!(
            child.summary.workspace_branch,
            parent.summary.workspace_branch
        );
        assert!(store.workspace_root(project, &child.summary).is_ok());
        let mut invalid = child.summary.clone();
        invalid.workspace_path = Some(dir.path().display().to_string());
        assert!(store.workspace_root(project, &invalid).is_err());

        let running = store
            .create_thread(
                project.to_string(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                Some("Running".to_string()),
            )
            .await
            .unwrap();

        let future = store
            .create_thread(
                project.to_string(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                Some("Future".to_string()),
            )
            .await
            .unwrap();

        let now = 1_000_000i64;
        // One-shot due on parent
        store
            .mutate_thread(project, &parent.summary.id, |t| {
                t.summary.schedule = Some(ThreadSchedule {
                    run_at: now - 100,
                    prompt: "one-shot".to_string(),
                    repeat_interval_ms: None,
                    last_result: None,
                    last_run_at: None,
                });
            })
            .await
            .unwrap();

        // Repeating due on child
        store
            .mutate_thread(project, &child.summary.id, |t| {
                t.summary.schedule = Some(ThreadSchedule {
                    run_at: now,
                    prompt: "repeat".to_string(),
                    repeat_interval_ms: Some(5000),
                    last_result: None,
                    last_run_at: None,
                });
            })
            .await
            .unwrap();

        // Due but running -> must not overlap
        store
            .mutate_thread(project, &running.summary.id, |t| {
                t.summary.status = "running".to_string();
                t.summary.schedule = Some(ThreadSchedule {
                    run_at: now - 50,
                    prompt: "overlap".to_string(),
                    repeat_interval_ms: None,
                    last_result: None,
                    last_run_at: None,
                });
            })
            .await
            .unwrap();

        // Future -> must not claim
        store
            .mutate_thread(project, &future.summary.id, |t| {
                t.summary.schedule = Some(ThreadSchedule {
                    run_at: now + 1000,
                    prompt: "later".to_string(),
                    repeat_interval_ms: None,
                    last_result: None,
                    last_run_at: None,
                });
            })
            .await
            .unwrap();

        let claimed = store.claim_due_schedules(project, now).await.unwrap();
        assert_eq!(claimed.len(), 2);

        // Second claim at same timestamp must be empty (atomic claim)
        let second = store.claim_due_schedules(project, now).await.unwrap();
        assert!(second.is_empty());

        // One-shot cleared, repeating advanced
        let p_after = store
            .get_thread(project, &parent.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert!(p_after.summary.schedule.is_none());

        let c_after = store
            .get_thread(project, &child.summary.id)
            .await
            .unwrap()
            .unwrap();
        let c_sched = c_after.summary.schedule.unwrap();
        assert_eq!(c_sched.run_at, now + 5000);
        assert_eq!(c_sched.last_run_at, Some(now));
    }

    #[tokio::test]
    async fn turn_checkpoint_lifecycle_captures_both_providers_in_a_shared_unborn_repo() {
        use crate::commands::{checkpoints, latex::turn_build::turn_build_checkpoints};

        let base = TempDir::new().unwrap();
        let repo_dir = base.path().join("repo");
        std::fs::create_dir(&repo_dir).unwrap();
        let project = repo_dir.to_str().unwrap();
        let git = |args: &[&str]| {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(project)
                .output()
                .unwrap();
            assert!(out.status.success(), "git {:?} failed", args);
        };
        git(&["init"]);
        git(&["config", "user.useConfigOnly", "true"]);
        git(&["config", "user.email", ""]);
        git(&["config", "user.name", ""]);

        let store = ThreadStore::new(base.path().join("store"));
        let mut prior_thread = None;
        for (message_id, provider) in [
            ("u1", AgentProviderId::Claude),
            ("u2", AgentProviderId::Codex),
        ] {
            let created = store
                .create_thread(
                    project.to_string(),
                    provider,
                    Some("Turn CP Test".to_string()),
                    None,
                    InteractionMode::Default,
                    RuntimeMode::AutoAcceptEdits,
                    None,
                )
                .await
                .unwrap();
            let thread_id = &created.summary.id;
            assert_eq!(
                store.workspace_root(project, &created.summary).unwrap(),
                repo_dir
            );
            std::fs::write(repo_dir.join("main.tex"), "\\documentclass{article}\n").unwrap();

            let running = store
                .mutate_thread(project, thread_id, |thread| {
                    ThreadStore::append_message_to_thread(
                        thread,
                        AgentMessage {
                            id: message_id.to_string(),
                            role: "user".to_string(),
                            created_at: 1,
                            completed_at: Some(1),
                            provider_id: None,
                            model: None,
                            parts: vec![],
                            changed_files: vec![],
                            error: None,
                            display_text: None,
                            display_label: None,
                        },
                    );
                    thread.summary.status = "running".to_string();
                })
                .await
                .unwrap()
                .unwrap();

            super::super::capture_turn_checkpoint(&running.summary, message_id, "before").await;
            assert!(turn_build_checkpoints(project, thread_id, message_id)
                .await
                .unwrap()
                .is_none());
            std::fs::write(
                repo_dir.join("main.tex"),
                "\\documentclass{article}\n% edited\n",
            )
            .unwrap();
            store
                .mutate_thread(project, thread_id, |thread| {
                    thread.summary.status = "idle".to_string();
                })
                .await
                .unwrap();

            let revisions = turn_build_checkpoints(project, thread_id, message_id)
                .await
                .unwrap()
                .unwrap();
            let snapshots = checkpoints::list_checkpoints(project.to_string())
                .await
                .unwrap();
            let before = snapshots
                .iter()
                .find(|c| c.commit_oid == revisions[0])
                .unwrap();
            let after = snapshots
                .iter()
                .find(|c| c.commit_oid == revisions[1])
                .unwrap();
            assert_ne!(before.tree_oid, after.tree_oid);

            let before_meta: serde_json::Value = serde_json::from_str(&before.message).unwrap();
            assert_eq!(before_meta["type"], "agentTurn");
            assert_eq!(&before_meta["threadId"], thread_id.as_str());
            assert_eq!(
                before_meta["providerId"],
                serde_json::to_value(provider).unwrap()
            );
            assert_eq!(before_meta["phase"], "before");
            let after_meta: serde_json::Value = serde_json::from_str(&after.message).unwrap();
            assert_eq!(after_meta["phase"], "after");

            super::super::capture_turn_checkpoint(&running.summary, message_id, "before").await;
            assert_eq!(
                turn_build_checkpoints(project, thread_id, message_id)
                    .await
                    .unwrap(),
                Some(revisions),
            );
            if let Some(other_thread) = prior_thread.as_deref() {
                assert!(turn_build_checkpoints(project, other_thread, message_id)
                    .await
                    .is_err());
            }
            prior_thread = Some(thread_id.clone());
        }

        git(&[
            "update-ref",
            "-d",
            "refs/worktree/orchestratex/checkpoints/turn-u2-before",
        ]);
        assert!(
            turn_build_checkpoints(project, prior_thread.as_deref().unwrap(), "u2")
                .await
                .unwrap()
                .is_none()
        );
        assert!(turn_build_checkpoints(project, "older-thread", "pruned")
            .await
            .unwrap()
            .is_none());
        assert!(
            turn_build_checkpoints(base.path().to_str().unwrap(), "plain-thread", "u3")
                .await
                .unwrap()
                .is_none()
        );
    }

    #[tokio::test]
    async fn message_display_fields_are_optional_and_used_for_thread_preview() {
        let legacy_json = serde_json::json!({
            "id": "legacy-1",
            "role": "user",
            "createdAt": 1000,
            "completedAt": 1000,
            "providerId": null,
            "model": null,
            "parts": [{ "type": "text", "id": "p1", "text": "Legacy prompt" }],
            "changedFiles": [],
            "error": null
        });
        let legacy_msg: AgentMessage = serde_json::from_value(legacy_json).unwrap();
        assert_eq!(legacy_msg.display_text, None);
        assert_eq!(legacy_msg.display_label, None);
        let serialized = serde_json::to_value(&legacy_msg).unwrap();
        assert!(serialized.get("displayText").is_none());
        assert!(serialized.get("displayLabel").is_none());

        let dir = TempDir::new().unwrap();
        let store = ThreadStore::new(dir.path().to_path_buf());
        let project = "/tmp/display-text-test";
        let created = store
            .create_thread(
                project.to_string(),
                AgentProviderId::Claude,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::AutoAcceptEdits,
                None,
            )
            .await
            .unwrap();

        store
            .mutate_thread(project, &created.summary.id, |t| {
                ThreadStore::append_message_to_thread(
                    t,
                    AgentMessage {
                        id: "fig-1".to_string(),
                        role: "user".to_string(),
                        created_at: 2000,
                        completed_at: Some(2000),
                        provider_id: None,
                        model: None,
                        parts: vec![AgentPart::Text {
                            id: "p1".to_string(),
                            text: "Create a figure for this paper.\n\nDescription: Flow chart"
                                .to_string(),
                        }],
                        changed_files: vec![],
                        error: None,
                        display_text: Some("Flow chart".to_string()),
                        display_label: Some("Figure request".to_string()),
                    },
                );
            })
            .await
            .unwrap();

        let reloaded = ThreadStore::new(dir.path().to_path_buf())
            .get_thread(project, &created.summary.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reloaded.summary.title, "Flow chart");
        assert_eq!(reloaded.summary.last_preview.as_deref(), Some("Flow chart"));
        assert_eq!(
            reloaded.messages[0].display_text.as_deref(),
            Some("Flow chart")
        );
        assert_eq!(
            reloaded.messages[0].display_label.as_deref(),
            Some("Figure request")
        );
    }
}
