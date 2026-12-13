use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{oneshot, Mutex};

use super::delegation::{self, ChildStatus, DelegateTask};
use super::store::ThreadStore;
use super::types::{
    now_millis, AgentMessage, AgentPart, AgentProviderId, AgentStreamEvent, AgentThread,
    PendingInteraction, ThreadLineageKind, ThreadSummary, ENABLED_PROVIDERS,
};
use super::{steer_turn, stop_turn, AgentManagerState};

const MAX_DEPTH: usize = 3;
const MAX_CHILDREN: usize = 8;
const MAX_CONCURRENT: usize = 4;
const MAX_DESCENDANTS: usize = 16;
pub(super) const MAX_ROOT_OPERATIONS: usize = 64;
const MAX_QUEUED: usize = 4;
const MAX_CALLS_PER_MINUTE: usize = 60;
const MAX_TEXT_BYTES: usize = 16 * 1024;
const POLL_INTERVAL: Duration = Duration::from_millis(250);
pub(super) const MAX_WAIT: Duration = Duration::from_secs(25);
const CONCURRENCY_LIMIT: &str = "A project can run up to 4 delegated children at once.";
pub(super) const ANTIGRAVITY_UNAVAILABLE: &str = "Not available for Antigravity";
const CHILD_UNAVAILABLE: &str = "Child thread is unavailable to this parent.";

#[derive(Default)]
pub(super) struct OrchestrationState {
    pub(super) mcp: super::orchestration_mcp::McpServer,
    pub(super) policy: Mutex<()>,
    pub(super) provider_approval: Mutex<()>,
    queues: Mutex<HashMap<(String, String), ChildQueue>>,
    context_requests: Mutex<HashMap<String, (String, oneshot::Sender<String>)>>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct SessionScope {
    pub project: String,
    pub parent: String,
    pub provider: AgentProviderId,
}

impl From<&ThreadSummary> for SessionScope {
    fn from(thread: &ThreadSummary) -> Self {
        Self {
            project: thread.project_path.clone(),
            parent: thread.id.clone(),
            provider: thread.provider_id,
        }
    }
}

pub(super) struct Session {
    pub scope: SessionScope,
    calls: Mutex<VecDeque<Instant>>,
    current: AtomicBool,
    wait: Mutex<()>,
}

impl Session {
    pub fn new(scope: SessionScope) -> Self {
        Self {
            scope,
            calls: Mutex::new(VecDeque::new()),
            current: AtomicBool::new(true),
            wait: Mutex::new(()),
        }
    }

    pub fn revoke(&self) {
        self.current.store(false, Ordering::Release);
    }

    pub fn is_current(&self) -> bool {
        self.current.load(Ordering::Acquire)
    }

    pub fn require_current(&self) -> Result<(), String> {
        self.is_current()
            .then_some(())
            .ok_or_else(|| "Delegation session was revoked.".into())
    }

    async fn check_rate(&self, now: Instant) -> Result<(), String> {
        let mut calls = self.calls.lock().await;
        while calls
            .front()
            .is_some_and(|time| now.duration_since(*time) >= Duration::from_secs(60))
        {
            calls.pop_front();
        }
        if calls.len() >= MAX_CALLS_PER_MINUTE {
            return Err("Delegation limit reached (60 calls per minute).".into());
        }
        calls.push_back(now);
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "name",
    content = "arguments",
    rename_all = "snake_case",
    deny_unknown_fields
)]
enum Call {
    Delegate {
        provider: AgentProviderId,
        model: Option<String>,
        effort: Option<String>,
        task: String,
        title: Option<String>,
    },
    SendMessage {
        child_id: String,
        message: String,
    },
    Steer {
        child_id: String,
        message: String,
    },
    Status {
        child_id: Option<String>,
    },
    ReadResult {
        child_id: String,
    },
    Wait {
        child_id: String,
        timeout_ms: Option<u64>,
    },
    Cancel {
        child_id: String,
    },
}

pub(super) const TOOLS: [(&str, &str, &str); 7] = [
    (
        "delegate",
        "Start a child in this thread's checkout. Returns its child_id.",
        "Delegate a task",
    ),
    (
        "send_message",
        "Queue a new turn for a child, or start it when ready.",
        "Send a child message",
    ),
    (
        "steer",
        "Update a working child. Providers without native steering stop and restart the turn.",
        "Steer a child",
    ),
    (
        "status",
        "Check a child or list all delegated descendants, including ones waiting for the user.",
        "Check child status",
    ),
    (
        "read_result",
        "Read the latest completed child turn's final text and outcome.",
        "Read a child result",
    ),
    (
        "wait",
        "Wait for a child to finish or need user input, up to 25 seconds.",
        "Wait for a child",
    ),
    (
        "cancel",
        "Stop an active child turn and discard queued child messages.",
        "Cancel a child turn",
    ),
];

pub(super) fn tool_list() -> Value {
    json!(TOOLS.map(|(name, description, _)| {
        let (mut properties, mut required) = match name {
            "delegate" => (json!({
                "provider": {"type":"string","enum":ENABLED_PROVIDERS},
                "model": {"type":"string","description":"Omit to inherit the same provider's model."},
                "effort": {"type":"string","description":"Omit to inherit the same provider's reasoning effort."},
                "task": {"type":"string"}, "title": {"type":"string"}
            }), json!(["provider","task"])),
            "send_message" | "steer" => (json!({
                "child_id": {"type":"string"}, "message": {"type":"string"}
            }), json!(["child_id","message"])),
            "wait" => (json!({
                "child_id": {"type":"string"}, "timeout_ms": {"type":"integer","minimum":0,"maximum":25000}
            }), json!(["child_id"])),
            "status" => (json!({"child_id":{"type":"string"}}), json!([])),
            _ => (json!({"child_id":{"type":"string"}}), json!(["child_id"])),
        };
        if is_mutating(name) {
            properties["operation_id"] = json!({
                "type":"string",
                "description":"A UUID for this operation. Reuse it when retrying the same operation."
            });
            required.as_array_mut().expect("JSON schema required list").push(json!("operation_id"));
        }
        json!({"name":name,"description":description,"inputSchema":{
            "type":"object","properties":properties,"required":required,"additionalProperties":false
        }})
    }))
}

fn is_mutating(name: &str) -> bool {
    matches!(name, "delegate" | "send_message" | "steer" | "cancel")
}

pub(super) fn is_active(status: &str) -> bool {
    matches!(status, "starting" | "running" | "retry" | "waiting_input")
}

pub(super) fn subtree(threads: &[ThreadSummary], root: &str) -> Vec<ThreadSummary> {
    let mut found = vec![root.to_owned()];
    let mut next = 0;
    while next < found.len() {
        for child in threads
            .iter()
            .filter(|thread| {
                thread.lineage_kind == Some(ThreadLineageKind::Delegate)
                    && thread.parent_thread_id.as_deref() == Some(found[next].as_str())
            })
            .collect::<Vec<_>>()
        {
            if !found.contains(&child.id) {
                found.push(child.id.clone());
            }
        }
        next += 1;
    }
    threads
        .iter()
        .filter(|thread| found.contains(&thread.id))
        .cloned()
        .collect()
}

pub(super) fn lineage_root<'a>(threads: &'a [ThreadSummary], thread: &'a ThreadSummary) -> &'a str {
    let mut current = thread;
    for _ in 0..MAX_DEPTH {
        if current.lineage_kind != Some(ThreadLineageKind::Delegate) {
            break;
        }
        let Some(parent) = current
            .parent_thread_id
            .as_deref()
            .and_then(|id| find_thread(threads, &thread.project_path, id))
        else {
            break;
        };
        current = parent;
    }
    &current.id
}

fn find_thread<'a>(
    threads: &'a [ThreadSummary],
    project: &str,
    id: &str,
) -> Option<&'a ThreadSummary> {
    threads
        .iter()
        .find(|t| t.id == id && t.project_path == project)
}

/// Follow delegation edges only. A user-created fork has a separate transcript and authority.
fn distance(
    threads: &[ThreadSummary],
    project: &str,
    ancestor: &str,
    target: &ThreadSummary,
) -> Option<usize> {
    let mut current = target;
    for depth in 1..=MAX_DEPTH {
        if current.archived
            || current.project_path != project
            || current.lineage_kind != Some(ThreadLineageKind::Delegate)
        {
            return None;
        }
        current = find_thread(threads, project, current.parent_thread_id.as_deref()?)?;
        if current.id == ancestor && ancestor != target.id {
            return Some(depth);
        }
    }
    None
}

fn validate_lineage_settings(parent: &ThreadSummary, child: &ThreadSummary) -> Result<(), String> {
    if parent.workspace_path.is_none() && super::worktree::owns_workspace(child) {
        let mut inherited = child.clone();
        inherited.workspace_path = None;
        return delegation::validate_child_settings(parent, &inherited);
    }
    delegation::validate_child_settings(parent, child)
}

fn validate_ancestry(threads: &[ThreadSummary], thread: &ThreadSummary) -> Result<usize, String> {
    let mut current = thread;
    for depth in 0..=MAX_DEPTH {
        if current.lineage_kind != Some(ThreadLineageKind::Delegate) {
            return Ok(depth);
        }
        let parent = current
            .parent_thread_id
            .as_deref()
            .and_then(|id| find_thread(threads, &thread.project_path, id))
            .ok_or(CHILD_UNAVAILABLE)?;
        if parent.archived {
            return Err(CHILD_UNAVAILABLE.into());
        }
        validate_lineage_settings(parent, current)?;
        current = parent;
    }
    Err(format!("Delegation is limited to {MAX_DEPTH} levels."))
}

pub(super) fn validate_spawn(
    threads: &[ThreadSummary],
    parent: &ThreadSummary,
) -> Result<(), String> {
    if validate_ancestry(threads, parent)? >= MAX_DEPTH {
        return Err(format!("Delegation is limited to {MAX_DEPTH} levels."));
    }
    if threads
        .iter()
        .filter(|child| {
            child.lineage_kind == Some(ThreadLineageKind::Delegate)
                && child.parent_thread_id.as_deref() == Some(&parent.id)
                && child.project_path == parent.project_path
        })
        .count()
        >= MAX_CHILDREN
    {
        return Err(format!(
            "A parent can have up to {MAX_CHILDREN} delegated children."
        ));
    }
    let root = lineage_root(threads, parent);
    if subtree(threads, root).len() > MAX_DESCENDANTS {
        return Err(format!(
            "A delegation tree can have up to {MAX_DESCENDANTS} descendants."
        ));
    }
    check_concurrent(threads, &parent.project_path)
}

fn check_concurrent(threads: &[ThreadSummary], project: &str) -> Result<(), String> {
    check_capacity(threads, project, None)
}

fn check_capacity(
    threads: &[ThreadSummary],
    project: &str,
    reservation: Option<&str>,
) -> Result<(), String> {
    if threads
        .iter()
        .filter(|child| {
            child.project_path == project
                && reservation != Some(child.id.as_str())
                && child.lineage_kind == Some(ThreadLineageKind::Delegate)
                && is_active(&child.status)
        })
        .count()
        >= MAX_CONCURRENT
    {
        return Err(CONCURRENCY_LIMIT.into());
    }
    Ok(())
}

pub(super) async fn validate_dispatch(
    store: &ThreadStore,
    thread: &ThreadSummary,
    reserved: bool,
) -> Result<(), String> {
    if thread.lineage_kind == Some(ThreadLineageKind::Delegate) {
        let threads = store.list_threads(&thread.project_path).await?;
        validate_ancestry(&threads, thread)?;
        check_capacity(
            &threads,
            &thread.project_path,
            reserved.then_some(thread.id.as_str()),
        )?;
    }
    store.workspace_root(&thread.project_path, thread)?;
    Ok(())
}

pub(super) async fn validate_update(
    store: &ThreadStore,
    next: &ThreadSummary,
) -> Result<(), String> {
    let threads = store.list_threads(&next.project_path).await?;
    validate_ancestry(&threads, next)?;
    for child in threads
        .iter()
        .filter(|child| distance(&threads, &next.project_path, &next.id, child) == Some(1))
    {
        validate_lineage_settings(next, child)?;
    }
    Ok(())
}

pub(super) fn authorize_parent(
    threads: &[ThreadSummary],
    scope: &SessionScope,
    active: bool,
) -> Result<(), String> {
    let parent = find_thread(threads, &scope.project, &scope.parent)
        .filter(|t| t.provider_id == scope.provider && !t.archived)
        .ok_or("Delegation session is unavailable.")?;
    parent.provider_id.require_enabled()?;
    if !parent.allow_agent_delegation {
        return Err("Let agents delegate is turned off for this thread.".into());
    }
    if active && parent.status != "running" {
        return Err("Delegation tools require an active parent turn.".into());
    }
    validate_ancestry(threads, parent)?;
    Ok(())
}

fn authorize_child<'a>(
    threads: &'a [ThreadSummary],
    scope: &SessionScope,
    id: &str,
) -> Result<&'a ThreadSummary, String> {
    let parent = find_thread(threads, &scope.project, &scope.parent).ok_or(CHILD_UNAVAILABLE)?;
    let child = find_thread(threads, &scope.project, id)
        .filter(|t| {
            !t.archived
                && t.workspace_path == parent.workspace_path
                && distance(threads, &scope.project, &scope.parent, t).is_some()
        })
        .ok_or(CHILD_UNAVAILABLE)?;
    validate_ancestry(threads, child)?;
    Ok(child)
}

#[derive(Clone, Copy)]
pub(super) enum DispatchClaim<'a> {
    Reserved {
        session: Option<&'a Session>,
        parent: &'a str,
    },
    Steered(&'a Session),
}

impl DispatchClaim<'_> {
    pub fn reserved(self) -> bool {
        matches!(self, Self::Reserved { .. })
    }

    pub async fn validate(
        self,
        app: &AppHandle,
        store: &ThreadStore,
        child: &ThreadSummary,
    ) -> Result<(), String> {
        if let Self::Reserved { parent, .. } = self {
            if child.status != "starting" || child.parent_thread_id.as_deref() != Some(parent) {
                return Err(CHILD_UNAVAILABLE.into());
            }
        }
        self.validate_session(app, store, child).await
    }

    pub async fn validate_session(
        self,
        app: &AppHandle,
        store: &ThreadStore,
        child: &ThreadSummary,
    ) -> Result<(), String> {
        let session = match self {
            Self::Reserved { session, .. } => session,
            Self::Steered(session) => Some(session),
        };
        if let Some(session) = session {
            let threads = project_threads(app, store, session, true).await?;
            authorize_child(&threads, &session.scope, &child.id)?;
        }
        Ok(())
    }
}

pub(super) struct ControlAuthorization<'a> {
    pub session: &'a Session,
    expected_turn: String,
}

impl<'a> ControlAuthorization<'a> {
    async fn capture(
        store: &ThreadStore,
        session: &'a Session,
        child: &ThreadSummary,
    ) -> Result<Self, String> {
        let expected_turn = store
            .active_turn_id(&child.project_path, &child.id)
            .await?
            .ok_or("The child has no active turn.")?;
        Ok(Self {
            session,
            expected_turn,
        })
    }

    pub async fn validate(
        &self,
        app: &AppHandle,
        store: &ThreadStore,
        child: &ThreadSummary,
    ) -> Result<(), String> {
        let threads = project_threads(app, store, self.session, true).await?;
        authorize_child(&threads, &self.session.scope, &child.id)?;
        let current = store.active_turn_id(&child.project_path, &child.id).await?;
        if current.as_deref() != Some(self.expected_turn.as_str()) {
            return Err("The child's active turn has changed.".into());
        }
        Ok(())
    }
}

fn text_arg(text: String) -> Result<String, String> {
    if text.trim().is_empty() || text.len() > MAX_TEXT_BYTES {
        return Err("Enter a nonempty task or message of at most 16 KiB.".into());
    }
    Ok(text)
}

fn identifier(value: &str) -> bool {
    !value.starts_with('-')
        && !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"-_./:@".contains(&c))
}

pub(super) fn pending_kind(pending: &PendingInteraction) -> &'static str {
    match pending {
        PendingInteraction::Question { .. } => "question",
        PendingInteraction::Approval { .. } => "approval",
        PendingInteraction::PlanApproval { .. } => "planApproval",
    }
}

async fn child_status(
    store: &ThreadStore,
    state: &OrchestrationState,
    child: &ThreadSummary,
) -> Result<Value, String> {
    let (summary, pending) = store
        .get_thread_status(&child.project_path, &child.id)
        .await?
        .ok_or(CHILD_UNAVAILABLE)?;
    let queues = state.queues.lock().await;
    let queued = queues
        .get(&(child.project_path.clone(), child.id.clone()))
        .map_or(0, |queue| queue.turns.len());
    Ok(json!({
        "child_id": child.id, "title": summary.title, "provider": summary.provider_id,
        "state": ChildStatus::from(&summary), "last_activity_ms": summary.updated_at,
        "pending": pending, "queued_turns": queued
    }))
}

fn latest_result(thread: &AgentThread) -> Result<Value, String> {
    let state = ChildStatus::from(&thread.summary);
    if matches!(
        state,
        ChildStatus::Working | ChildStatus::Waiting | ChildStatus::Ready
    ) {
        return Err("The child has no finished turn to read yet.".into());
    }
    // Tool cards are kept outside the provider's transcript. Limit output to the latest turn.
    let turn_start = thread
        .messages
        .iter()
        .rposition(|m| m.role == "user" && m.display_label.as_deref() != Some("Steer"));
    let messages = turn_start.map_or(thread.messages.as_slice(), |index| {
        &thread.messages[index..]
    });
    let final_message = messages
        .iter()
        .rev()
        .find(|m| m.role == "assistant" && m.completed_at.is_some());
    let mut output = String::new();
    if let Some(message) = final_message {
        for part in &message.parts {
            if let AgentPart::Text { text, .. } = part {
                let remaining = MAX_TEXT_BYTES.saturating_sub(output.len());
                let mut end = text.len().min(remaining.saturating_sub(1));
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                if end > 0 {
                    if !output.is_empty() {
                        output.push('\n');
                    }
                    output.push_str(&text[..end]);
                }
            }
        }
    }
    let error = messages
        .iter()
        .rev()
        .find_map(|m| m.error.as_deref())
        .map(|error| error.chars().take(512).collect::<String>());
    Ok(json!({"child_id":thread.summary.id,"state":state,"output":output,"error":error}))
}

#[derive(Clone)]
struct QueuedTurn {
    id: String,
    session: Arc<Session>,
    message: String,
}

struct ChildQueue {
    worker_id: String,
    turns: VecDeque<QueuedTurn>,
}

impl OrchestrationState {
    pub async fn clear_queues(&self) {
        self.queues.lock().await.clear();
        self.context_requests.lock().await.clear();
    }

    async fn clear_queue(&self, key: &(String, String)) -> bool {
        self.queues.lock().await.remove(key).is_some()
    }

    async fn enqueue(
        &self,
        key: &(String, String),
        turn: QueuedTurn,
    ) -> Result<Option<String>, String> {
        let mut queues = self.queues.lock().await;
        let mut worker = None;
        let queue = queues.entry(key.clone()).or_insert_with(|| {
            worker = Some(turn.id.clone());
            ChildQueue {
                worker_id: turn.id.clone(),
                turns: VecDeque::new(),
            }
        });
        if queue.turns.len() >= MAX_QUEUED {
            return Err(format!("The child already has {MAX_QUEUED} queued turns."));
        }
        queue.turns.push_back(turn);
        Ok(worker)
    }

    async fn queue_head(&self, key: &(String, String), worker_id: &str) -> Option<QueuedTurn> {
        self.queues
            .lock()
            .await
            .get(key)
            .filter(|queue| queue.worker_id == worker_id)
            .and_then(|queue| queue.turns.front().cloned())
    }

    async fn dequeue(&self, key: &(String, String), id: &str) -> bool {
        let mut queues = self.queues.lock().await;
        let Some(queue) = queues.get_mut(key) else {
            return false;
        };
        if queue.turns.front().is_none_or(|first| first.id != id) {
            return false;
        }
        queue.turns.pop_front();
        if queue.turns.is_empty() {
            queues.remove(key);
        }
        true
    }
}

pub(super) async fn clear_queue(state: &AgentManagerState, project: &str, thread: &str) -> bool {
    state
        .orchestration
        .clear_queue(&(project.to_string(), thread.to_string()))
        .await
}

async fn publish_queue(
    app: &AppHandle,
    store: &ThreadStore,
    state: &OrchestrationState,
    key: &(String, String),
) {
    if crate::commands::fs::require_open_project(&app.state(), &key.0).is_err() {
        return;
    }
    let queues = state.queues.lock().await;
    let count = queues.get(key).map_or(0, |queue| queue.turns.len());
    let _ = store
        .mutate_thread_memory(&key.0, &key.1, |thread| {
            thread.summary.queued_agent_turns = count;
        })
        .await;
    if let Ok(Some(thread)) = store.get_thread_summary(&key.0, &key.1).await {
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::ThreadUpdated { thread },
        );
    }
}

pub(super) async fn cancel_queue(
    app: &AppHandle,
    state: &AgentManagerState,
    store: &ThreadStore,
    project: &str,
    child: &str,
) {
    if clear_queue(state, project, child).await {
        publish_queue(
            app,
            store,
            &state.orchestration,
            &(project.to_string(), child.to_string()),
        )
        .await;
    }
}

async fn send_child(
    app: &AppHandle,
    store: &ThreadStore,
    session: &Arc<Session>,
    child: &ThreadSummary,
    message: String,
) -> Result<Value, String> {
    let state = app.state::<AgentManagerState>();
    let _lifecycle = state.lifecycle.read().await;
    let _policy = state.orchestration.policy.lock().await;
    let threads = project_threads(app, store, session, true).await?;
    let scope = &session.scope;
    authorize_child(&threads, scope, &child.id)?;
    let key = (scope.project.clone(), child.id.clone());
    let pending = QueuedTurn {
        id: uuid::Uuid::new_v4().to_string(),
        session: session.clone(),
        message,
    };
    let worker = state.orchestration.enqueue(&key, pending).await?;
    publish_queue(app, store, &state.orchestration, &key).await;
    if let Some(worker) = worker {
        let app = app.clone();
        let store = state.get_store(&app).await?;
        tauri::async_runtime::spawn(async move { run_queue(&app, &store, key, worker).await });
    }
    child_status(store, &state.orchestration, child).await
}

async fn run_queue(app: &AppHandle, store: &ThreadStore, key: (String, String), worker: String) {
    let state = app.state::<AgentManagerState>();
    while let Some(turn) = state.orchestration.queue_head(&key, &worker).await {
        let resolution = async {
            let threads = project_threads(app, store, &turn.session, false).await?;
            let child = authorize_child(&threads, &turn.session.scope, &key.1)?;
            if is_active(&child.status) || check_concurrent(&threads, &key.0).is_err() {
                return Ok(false);
            }
            let result = super::dispatch_queued_child(
                app,
                &turn.session,
                &key.1,
                &turn.id,
                turn.message.clone(),
            )
            .await;
            match result {
                Err(error) if error == super::THREAD_BUSY || error == CONCURRENCY_LIMIT => {
                    Ok(false)
                }
                other => other.map(|()| true),
            }
        }
        .await;
        if resolution == Ok(false) {
            tokio::time::sleep(POLL_INTERVAL).await;
            continue;
        }
        if !state.orchestration.dequeue(&key, &turn.id).await {
            return;
        }
        publish_queue(app, store, &state.orchestration, &key).await;
    }
}

/// Recheck a queued request as the dispatcher claims the turn, under the same lock as Stop.
pub(super) async fn validate_queued(
    app: &AppHandle,
    store: &ThreadStore,
    session: &Session,
    thread: &str,
    id: &str,
) -> Result<(), String> {
    let threads = project_threads(app, store, session, false).await?;
    let scope = &session.scope;
    authorize_child(&threads, scope, thread)?;
    let state = app.state::<AgentManagerState>();
    if state
        .orchestration
        .queues
        .lock()
        .await
        .get(&(scope.project.clone(), thread.to_string()))
        .and_then(|queue| queue.turns.front())
        .is_some_and(|turn| turn.id == id)
    {
        Ok(())
    } else {
        Err("The queued turn was cancelled.".into())
    }
}

async fn project_threads(
    app: &AppHandle,
    store: &ThreadStore,
    session: &Session,
    active: bool,
) -> Result<Vec<ThreadSummary>, String> {
    session.require_current()?;
    let scope = &session.scope;
    crate::commands::fs::require_open_project(&app.state(), &scope.project)?;
    let threads = store.list_threads(&scope.project).await?;
    authorize_parent(&threads, scope, active)?;
    Ok(threads)
}

async fn wait_for_child(
    app: &AppHandle,
    store: &ThreadStore,
    session: &Session,
    id: &str,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    let _wait = session
        .wait
        .try_lock()
        .map_err(|_| "This parent already has a wait in progress.")?;
    let scope = &session.scope;
    let timeout = Duration::from_millis(timeout_ms.unwrap_or(15_000)).min(MAX_WAIT);
    let deadline = tokio::time::Instant::now() + timeout;
    let state = app.state::<AgentManagerState>();
    loop {
        let threads = project_threads(app, store, session, true).await?;
        let child = authorize_child(&threads, scope, id)?;
        let status = child_status(store, &state.orchestration, child).await?;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if let Some(outcome) = wait_outcome(status, remaining.is_zero()) {
            return Ok(outcome);
        }
        tokio::time::sleep(remaining.min(POLL_INTERVAL)).await;
    }
}

fn wait_outcome(mut status: Value, elapsed: bool) -> Option<Value> {
    let pending = status["pending"].is_string() || status["state"] == "waiting";
    let working = status["state"] == "working" || status["queued_turns"].as_u64().unwrap_or(0) > 0;
    if !pending && working && !elapsed {
        return None;
    }
    status["timed_out"] = json!(!pending && working);
    Some(status)
}

fn require_steerable(child: &ThreadSummary) -> Result<(), String> {
    if matches!(child.status.as_str(), "running" | "retry") {
        Ok(())
    } else {
        Err("Steer requires a working child. Use send_message for an idle child.".into())
    }
}

async fn dispatch(
    app: &AppHandle,
    store: &ThreadStore,
    session: &Arc<Session>,
    call: Call,
) -> Result<Value, String> {
    let threads = project_threads(app, store, session, true).await?;
    let scope = &session.scope;
    let state = app.state::<AgentManagerState>();
    match call {
        Call::Delegate {
            provider,
            model,
            effort,
            task,
            title,
        } => {
            provider.require_enabled()?;
            if model.as_deref().is_some_and(|model| !identifier(model))
                || effort.as_deref().is_some_and(|effort| !identifier(effort))
            {
                return Err("Use a valid provider model and effort identifier.".into());
            }
            let parent = find_thread(&threads, &scope.project, &scope.parent)
                .ok_or("Parent thread is unavailable.")?;
            let same_provider = (provider == parent.provider_id).then_some(parent);
            let model = model.or_else(|| same_provider.and_then(|parent| parent.model.clone()));
            let effort =
                effort.or_else(|| same_provider.and_then(|parent| parent.reasoning_effort.clone()));
            let task = text_arg(task)?;
            let title = title
                .as_deref()
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .unwrap_or_else(|| task.lines().next().unwrap_or("Delegated task"))
                .chars()
                .take(100)
                .collect();
            let context = approved_context(app, &scope.project).await;
            let brief = format!("{context}{task}");
            let child = delegation::delegate_as_agent(
                app,
                session,
                DelegateTask {
                    project_path: scope.project.clone(),
                    parent_thread_id: scope.parent.clone(),
                    provider_id: provider,
                    brief,
                    model,
                    reasoning_effort: effort,
                    interaction_mode: None,
                    runtime_mode: None,
                    title: Some(title),
                    attachments: None,
                    display_text: None,
                    display_label: None,
                    separate_copy: false,
                    queue: None,
                },
            )
            .await?;
            Ok(
                json!({"child_id":child.summary.id, "title":child.summary.title,
                "state":child.status, "dispatch_error":child.dispatch_error}),
            )
        }
        Call::Status { child_id: None } => {
            let mut children = Vec::new();
            for child in threads
                .iter()
                .filter(|child| authorize_child(&threads, scope, &child.id).is_ok())
            {
                children.push(child_status(store, &state.orchestration, child).await?);
            }
            Ok(json!({"children":children}))
        }
        Call::Status { child_id: Some(id) } => {
            child_status(
                store,
                &state.orchestration,
                authorize_child(&threads, scope, &id)?,
            )
            .await
        }
        Call::ReadResult { child_id } => {
            authorize_child(&threads, scope, &child_id)?;
            latest_result(
                &store
                    .get_thread(&scope.project, &child_id)
                    .await?
                    .ok_or(CHILD_UNAVAILABLE)?,
            )
        }
        Call::Wait {
            child_id,
            timeout_ms,
        } => wait_for_child(app, store, session, &child_id, timeout_ms).await,
        Call::SendMessage { child_id, message } => {
            let child = authorize_child(&threads, scope, &child_id)?;
            send_child(app, store, session, child, text_arg(message)?).await
        }
        Call::Steer { child_id, message } => {
            let child = authorize_child(&threads, scope, &child_id)?;
            require_steerable(child)?;
            let authorization = ControlAuthorization::capture(store, session, child).await?;
            steer_turn(
                app.clone(),
                state,
                scope.project.clone(),
                child_id.clone(),
                text_arg(message)?,
                None,
                None,
                Some("Steer".into()),
                Some(&authorization),
            )
            .await?;
            Ok(json!({"child_id":child_id,"steered":true}))
        }
        Call::Cancel { child_id } => {
            let child = authorize_child(&threads, scope, &child_id)?;
            let authorization = ControlAuthorization::capture(store, session, child).await?;
            stop_turn(
                app.clone(),
                state,
                scope.project.clone(),
                child_id.clone(),
                Some(&authorization),
            )
            .await?;
            Ok(json!({"child_id":child_id,"cancelled":true}))
        }
    }
}

struct Audit {
    id: String,
    created_at: i64,
    tool: String,
    title: &'static str,
    input: Value,
}

impl Audit {
    fn pending(id: String, name: &str, arguments: &Value) -> Self {
        let tool = TOOLS.iter().find(|(tool, _, _)| *tool == name);
        // Keep task bodies and results in their child history. Never copy credentials into cards.
        let mut input = serde_json::Map::new();
        for key in [
            "child_id",
            "provider",
            "model",
            "effort",
            "title",
            "timeout_ms",
        ] {
            match arguments.get(key) {
                Some(Value::String(value)) => {
                    input.insert(
                        key.into(),
                        json!(super::orchestration_mcp::redact(value)
                            .chars()
                            .take(160)
                            .collect::<String>()),
                    );
                }
                Some(Value::Number(value)) => {
                    input.insert(key.into(), json!(value));
                }
                _ => {}
            }
        }
        Self {
            id,
            created_at: now_millis(),
            tool: tool.map_or("orchestration", |tool| tool.0).into(),
            title: tool.map_or("Agent orchestration", |tool| tool.2),
            input: Value::Object(input),
        }
    }

    fn part(&self, result: Option<&Result<Value, String>>) -> AgentPart {
        let output = result.and_then(|r| r.as_ref().ok()).map(|value| {
            let brief = match self.tool.as_str() {
                "delegate" => json!({"child_id":value["child_id"],"title":value["title"],"state":value["state"]}),
                "read_result" => json!({"child_id":value["child_id"],"state":value["state"]}),
                "status" if value["children"].is_array() => json!({"children":value["children"].as_array().map(Vec::len)}),
                _ => value.clone(),
            };
            brief.to_string()
        });
        let error = result.and_then(|r| {
            r.as_ref().err().cloned().or_else(|| {
                r.as_ref()
                    .ok()
                    .and_then(|r| r["dispatch_error"].as_str())
                    .map(str::to_owned)
            })
        });
        AgentPart::Tool {
            id: self.id.clone(),
            call_id: self.id.clone(),
            tool: format!("delegation.{}", self.tool),
            title: Some(self.title.into()),
            status: if error.is_some() {
                "error"
            } else if result.is_some() {
                "completed"
            } else {
                "running"
            }
            .into(),
            input: self.input.clone(),
            output: output.map(|value| super::orchestration_mcp::redact(&value)),
            error: error.map(|value| super::orchestration_mcp::redact(&value)),
            file_path: None,
            diff: None,
            parent_tool_call_id: None,
            orchestration_audit: true,
        }
    }

    fn entry(
        &self,
        scope: &SessionScope,
        result: Option<&Result<Value, String>>,
    ) -> super::store::AuditEntry {
        super::store::AuditEntry {
            parent: scope.parent.clone(),
            tool: self.tool.clone(),
            message: AgentMessage {
                id: self.id.clone(),
                role: "tool".into(),
                created_at: self.created_at,
                completed_at: result.map(|_| now_millis()),
                provider_id: Some(scope.provider),
                model: None,
                parts: vec![self.part(result)],
                changed_files: Vec::new(),
                error: None,
                display_text: None,
                display_label: Some("Agent orchestration".into()),
            },
            result: result.cloned(),
        }
    }
}

fn publish_audit(app: &AppHandle, parent: &str, message: AgentMessage, pending: bool) {
    let event = if pending {
        AgentStreamEvent::MessageAdded {
            thread_id: parent.into(),
            message,
        }
    } else {
        let message_id = message.id;
        let Some(part) = message.parts.into_iter().next() else {
            return;
        };
        AgentStreamEvent::PartUpdated {
            thread_id: parent.into(),
            message_id,
            part,
        }
    };
    let _ = app.emit_to("main", "agent-event", event);
}

pub(super) async fn call(
    app: &AppHandle,
    session: &Arc<Session>,
    name: &str,
    mut args: Value,
) -> Result<Value, String> {
    let state = app.state::<AgentManagerState>();
    let store = state.get_store(app).await?;
    let scope = &session.scope;
    project_threads(app, &store, session, true).await?;
    session.check_rate(Instant::now()).await?;
    let operation = if is_mutating(name) {
        Some(
            args.as_object_mut()
                .and_then(|args| args.remove("operation_id"))
                .and_then(|id| uuid::Uuid::parse_str(id.as_str()?).ok())
                .ok_or("A UUID operation_id is required for this tool.")?
                .to_string(),
        )
    } else {
        None
    };
    let request = serde_json::from_value(json!({"name":name,"arguments":args}))
        .map_err(|_| "Invalid orchestration tool or arguments.")?;
    let Some(operation) = operation else {
        return dispatch(app, &store, session, request).await;
    };
    let audit = Audit::pending(operation, name, &args);
    let pending = audit.entry(scope, None);
    let root = {
        let _lifecycle = state.lifecycle.read().await;
        let _policy = state.orchestration.policy.lock().await;
        let threads = project_threads(app, &store, session, true).await?;
        let parent = find_thread(&threads, &scope.project, &scope.parent)
            .ok_or("Delegation session is unavailable.")?;
        let root = lineage_root(&threads, parent).to_owned();
        match store.begin_audit(&scope.project, &root, &pending).await? {
            Some(prior) => {
                if prior.parent != scope.parent || prior.tool != name {
                    return Err("This operation ID is already in use.".into());
                }
                return prior.result.unwrap_or_else(|| Err(
                    "This operation is still running or its outcome is unknown. Check the child status before retrying.".into()
                ));
            }
            None => publish_audit(app, &scope.parent, pending.message, true),
        }
        root
    };
    let result = dispatch(app, &store, session, request).await;
    let entry = audit.entry(scope, Some(&result));
    let message = if store
        .complete_audit(&scope.project, &root, &entry)
        .await
        .is_ok()
    {
        entry.message
    } else {
        let unknown = Err("The operation finished, but its recorded outcome is unknown.".into());
        let message = audit.entry(scope, Some(&unknown)).message;
        let _ = store
            .mutate_thread_memory(&scope.project, &scope.parent, |thread| {
                if let Some(previous) = thread
                    .messages
                    .iter_mut()
                    .find(|previous| previous.id == message.id && previous.role == "tool")
                {
                    *previous = message.clone();
                }
            })
            .await;
        message
    };
    if crate::commands::fs::require_open_project(&app.state(), &scope.project).is_ok() {
        publish_audit(app, &scope.parent, message, false);
    }
    result
}

async fn approved_context(app: &AppHandle, project: &str) -> String {
    let state = app.state::<AgentManagerState>();
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    state
        .orchestration
        .context_requests
        .lock()
        .await
        .insert(id.clone(), (project.into(), tx));
    let _ = app.emit_to(
        "main",
        "agent-delegation-context-request",
        json!({"requestId":id,"projectPath":project}),
    );
    let context = tokio::time::timeout(Duration::from_secs(2), rx)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    state
        .orchestration
        .context_requests
        .lock()
        .await
        .remove(&id);
    context
}

#[tauri::command]
pub async fn agent_delegation_context(
    state: tauri::State<'_, AgentManagerState>,
    project_path: String,
    request_id: String,
    context: String,
) -> Result<(), String> {
    let mut requests = state.orchestration.context_requests.lock().await;
    if context.len() > 2 * 8192 + 256
        || !requests
            .get(&request_id)
            .is_some_and(|(project, _)| project == &project_path)
    {
        return Err("Delegation context request is unavailable.".into());
    }
    if let Some((_, sender)) = requests.remove(&request_id) {
        let _ = sender.send(super::orchestration_mcp::redact(&context));
    }
    Ok(())
}

pub(super) async fn update_support(
    app: &AppHandle,
    store: &ThreadStore,
    thread: &ThreadSummary,
    supported: bool,
) {
    if !thread.allow_agent_delegation || thread.agent_delegation_supported == Some(supported) {
        return;
    }
    if let Ok(Some(updated)) = store
        .mutate_thread(&thread.project_path, &thread.id, |t| {
            t.summary.agent_delegation_supported = Some(supported);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::agent::types::{InteractionMode, RuntimeMode};

    async fn thread(
        store: &ThreadStore,
        project: &str,
        parent: Option<&ThreadSummary>,
    ) -> ThreadSummary {
        store
            .create_thread_with_parent(
                project.into(),
                AgentProviderId::Codex,
                None,
                None,
                InteractionMode::Default,
                RuntimeMode::ApprovalRequired,
                None,
                parent,
            )
            .await
            .unwrap()
            .summary
    }

    #[test]
    fn provider_schema_advertises_only_enabled_targets() {
        let delegate = tool_list()
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "delegate")
            .cloned()
            .unwrap();
        assert_eq!(
            delegate["inputSchema"]["properties"]["provider"]["enum"],
            json!(["claude", "codex", "grok", "opencode"])
        );
        assert!(AgentProviderId::Claude.require_enabled().is_ok());
        assert!(AgentProviderId::Codex.require_enabled().is_ok());
        assert!(AgentProviderId::Antigravity.require_enabled().is_err());
        assert!(AgentProviderId::CustomAcp.require_enabled().is_err());
    }

    #[tokio::test]
    async fn authorization_is_local_to_delegation_edges_and_project() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let mut root = thread(&store, "/demo", None).await;
        root.status = "running".into();
        root.allow_agent_delegation = true;
        let child = thread(&store, "/demo", Some(&root)).await;
        let grandchild = thread(&store, "/demo", Some(&child)).await;
        let other = thread(&store, "/demo", None).await;
        let cross_project = thread(&store, "/different", Some(&root)).await;
        let mut fork = thread(&store, "/demo", Some(&root)).await;
        fork.lineage_kind = Some(ThreadLineageKind::Fork);
        let mut threads = vec![
            root.clone(),
            child.clone(),
            grandchild.clone(),
            other.clone(),
            cross_project.clone(),
            fork.clone(),
        ];
        let scope = SessionScope::from(&root);
        authorize_parent(&threads, &scope, true).unwrap();
        assert!(authorize_child(&threads, &scope, &child.id).is_ok());
        assert!(authorize_child(&threads, &scope, &grandchild.id).is_ok());
        for unavailable in [
            root.id.as_str(),
            other.id.as_str(),
            cross_project.id.as_str(),
            fork.id.as_str(),
        ] {
            assert_eq!(
                authorize_child(&threads, &scope, unavailable).unwrap_err(),
                CHILD_UNAVAILABLE
            );
        }
        assert_eq!(
            authorize_child(&threads, &SessionScope::from(&child), &root.id).unwrap_err(),
            CHILD_UNAVAILABLE
        );
        threads[0].allow_agent_delegation = false;
        assert!(authorize_parent(&threads, &scope, true).is_err());
        threads[0].allow_agent_delegation = true;
        threads[0].status = "idle".into();
        assert!(authorize_parent(&threads, &scope, true).is_err());
        assert!(authorize_parent(&threads, &scope, false).is_ok());
        threads[0].provider_id = AgentProviderId::Claude;
        assert!(authorize_parent(&threads, &scope, false).is_err());
    }

    #[tokio::test]
    async fn inheritance_and_all_spawn_limits_fail_closed() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let root = thread(&store, "/demo", None).await;
        let mut threads = vec![root.clone()];
        for _ in 0..MAX_DEPTH {
            let next = thread(&store, "/demo", threads.last()).await;
            threads.push(next);
        }
        let leaf = threads.last().unwrap();
        assert!(validate_spawn(&threads, leaf)
            .unwrap_err()
            .contains("levels"));
        for _ in 0..MAX_CHILDREN - 1 {
            threads.push(thread(&store, "/demo", Some(&root)).await);
        }
        assert!(validate_spawn(&threads, &root)
            .unwrap_err()
            .contains("children"));
        for child in threads.iter_mut().skip(1).take(MAX_CONCURRENT) {
            child.status = "waiting_input".into();
        }
        assert_eq!(
            check_concurrent(&threads, "/demo").unwrap_err(),
            CONCURRENCY_LIMIT
        );
        assert!(check_concurrent(&threads, "/different").is_ok());

        let mut child = threads[1].clone();
        child.runtime_mode = RuntimeMode::FullAccess;
        assert!(delegation::validate_child_settings(&root, &child).is_err());
        child.runtime_mode = root.runtime_mode;
        child.workspace_path = Some("/other/checkout".into());
        assert!(delegation::validate_child_settings(&root, &child).is_err());
        child.workspace_path = root.workspace_path.clone();
        let mut planning_parent = root;
        planning_parent.interaction_mode = InteractionMode::Plan;
        assert!(delegation::validate_child_settings(&planning_parent, &child).is_err());
    }

    #[tokio::test]
    async fn reservations_count_before_child_launch_and_subtree_cleanup_excludes_forks() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let root = thread(&store, "/demo", None).await;
        let other_root = thread(&store, "/demo", None).await;
        let mut threads = vec![root.clone(), other_root];
        for _ in 0..MAX_CONCURRENT {
            assert!(validate_spawn(&threads, &root).is_ok());
            let mut child = thread(&store, "/demo", Some(&root)).await;
            child.status = "starting".into();
            threads.push(child);
        }
        assert_eq!(
            validate_spawn(&threads, &root).unwrap_err(),
            CONCURRENCY_LIMIT
        );
        let reserved = threads.last().unwrap();
        assert!(check_capacity(&threads, "/demo", Some(&reserved.id)).is_ok());
        let grandchild = thread(&store, "/demo", Some(reserved)).await;
        threads.push(grandchild.clone());
        let mut fork = thread(&store, "/demo", Some(&root)).await;
        fork.lineage_kind = Some(ThreadLineageKind::Fork);
        threads.push(fork.clone());
        let stopped = subtree(&threads, &root.id);
        assert_eq!(stopped.len(), MAX_CONCURRENT + 2);
        assert!(stopped.iter().any(|thread| thread.id == grandchild.id));
        assert!(!stopped.iter().any(|thread| thread.id == fork.id));
    }

    #[tokio::test]
    async fn enforces_tree_cap_and_ancestor_plan_on_interaction_changes() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let mut root = thread(&store, "/demo", None).await;
        root.interaction_mode = InteractionMode::Plan;
        store
            .mutate_thread("/demo", &root.id, |thread| {
                thread.summary.interaction_mode = InteractionMode::Plan;
            })
            .await
            .unwrap();
        let mut child = thread(&store, "/demo", Some(&root)).await;
        child.interaction_mode = InteractionMode::Plan;
        store
            .mutate_thread("/demo", &child.id, |thread| {
                thread.summary.interaction_mode = InteractionMode::Plan;
            })
            .await
            .unwrap();
        assert!(validate_update(&store, &child).await.is_ok());
        let mut exits_plan = child.clone();
        exits_plan.interaction_mode = InteractionMode::Default;
        assert!(validate_update(&store, &exits_plan).await.is_err());
        exits_plan.provider_id = AgentProviderId::Antigravity;
        assert_eq!(
            validate_update(&store, &exits_plan).await.unwrap_err(),
            "This agent provider is disabled."
        );

        let mut threads = vec![root, child.clone()];
        let mut branch_parent = child.clone();
        for index in 1..MAX_DESCENDANTS {
            let parent = if index < MAX_CHILDREN {
                &child
            } else {
                &branch_parent
            };
            let mut descendant = thread(&store, "/demo", Some(parent)).await;
            descendant.interaction_mode = InteractionMode::Plan;
            if index == 1 {
                branch_parent = descendant.clone();
            }
            threads.push(descendant);
        }
        assert!(validate_spawn(&threads, &child)
            .unwrap_err()
            .contains("descendants"));
    }

    #[tokio::test]
    async fn turn_identity_changes_on_replacement_and_is_cleared_on_stop() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let child = thread(&store, "/demo", None).await;
        let message = |id: &str, label: Option<&str>| AgentMessage {
            id: id.into(),
            role: "user".into(),
            created_at: 0,
            completed_at: Some(0),
            provider_id: None,
            model: None,
            parts: Vec::new(),
            changed_files: Vec::new(),
            error: None,
            display_text: None,
            display_label: label.map(str::to_owned),
        };
        store
            .mutate_thread("/demo", &child.id, |thread| {
                thread.summary.status = "running".into();
                thread.messages.extend([
                    message("original", None),
                    message("mid-turn", Some("Steer")),
                ]);
            })
            .await
            .unwrap();
        let session = Session::new(SessionScope::from(&child));
        let captured = ControlAuthorization::capture(&store, &session, &child)
            .await
            .unwrap();
        assert_eq!(captured.expected_turn, "original");
        store
            .mutate_thread("/demo", &child.id, |thread| {
                thread.messages.push(message("replacement", None));
            })
            .await
            .unwrap();
        assert_ne!(
            store.active_turn_id("/demo", &child.id).await.unwrap(),
            Some(captured.expected_turn)
        );
        session.revoke();
        assert!(session.require_current().is_err());
        store
            .mutate_thread("/demo", &child.id, |thread| {
                thread.summary.status = "idle".into();
            })
            .await
            .unwrap();
        assert_eq!(
            store.active_turn_id("/demo", &child.id).await.unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn send_steer_wait_and_cancel_respect_child_state_and_queue_generation() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let root = thread(&store, "/demo", None).await;
        let mut child = thread(&store, "/demo", Some(&root)).await;
        let scope = SessionScope::from(&root);
        let queue = OrchestrationState::default();
        let key = (scope.project.clone(), child.id.clone());
        let send = |id: usize| QueuedTurn {
            id: id.to_string(),
            session: Arc::new(Session::new(scope.clone())),
            message: format!("task {id}"),
        };
        assert!(require_steerable(&child).is_err());
        child.status = "running".into();
        assert!(require_steerable(&child).is_ok());
        let worker_id = queue.enqueue(&key, send(1)).await.unwrap().unwrap();
        for id in 2..=MAX_QUEUED {
            assert!(queue.enqueue(&key, send(id)).await.unwrap().is_none());
        }
        assert!(queue.enqueue(&key, send(MAX_QUEUED + 1)).await.is_err());
        assert_eq!(
            queue.queue_head(&key, &worker_id).await.unwrap().message,
            "task 1"
        );
        assert!(queue.dequeue(&key, "1").await);
        assert_eq!(
            queue.queue_head(&key, &worker_id).await.unwrap().message,
            "task 2"
        );
        assert!(wait_outcome(json!({"state":"working","queued_turns":3}), false).is_none());
        assert_eq!(
            wait_outcome(json!({"state":"working"}), true).unwrap()["timed_out"],
            true
        );
        child.status = "waiting_input".into();
        assert!(require_steerable(&child).is_err());
        assert_eq!(
            wait_outcome(
                json!({"state":ChildStatus::from(&child),"pending":"approval","queued_turns":3}),
                false
            )
            .unwrap()["timed_out"],
            false
        );
        assert!(queue.clear_queue(&key).await);
        assert!(queue.enqueue(&key, send(10)).await.unwrap().is_some());
        assert!(queue.queue_head(&key, &worker_id).await.is_none());
        assert!(!queue.dequeue(&key, "2").await);
        child.status = "idle".into();
        child.last_turn_cancelled = true;
        assert_eq!(ChildStatus::from(&child), ChildStatus::Cancelled);
        assert_eq!(
            wait_outcome(json!({"state":ChildStatus::from(&child)}), false).unwrap()["state"],
            "cancelled"
        );
    }

    #[tokio::test]
    async fn audit_deduplicates_effects_and_recovers_unknown_outcomes() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let parent = thread(&store, "/demo", None).await;
        let scope = SessionScope::from(&parent);
        let token = format!("otx_mcp_{}", "1".repeat(64));
        let audit = Audit::pending(
            uuid::Uuid::new_v4().to_string(),
            "delegate",
            &json!({"model":token, "task":"private task"}),
        );
        let pending = audit.entry(&scope, None);
        assert!(store
            .begin_audit("/demo", &parent.id, &pending)
            .await
            .unwrap()
            .is_none());
        assert!(store
            .begin_audit("/demo", &parent.id, &pending)
            .await
            .unwrap()
            .unwrap()
            .result
            .is_none());
        let reloaded = ThreadStore::new(sandbox.path().into());
        let saved = reloaded
            .get_thread("/demo", &parent.id)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(saved.messages[0].parts.first(), Some(AgentPart::Tool { status, orchestration_audit: true, .. }) if status == "error")
        );

        let outcome = Ok(json!({"child_id":"child","state":"done"}));
        store
            .complete_audit("/demo", &parent.id, &audit.entry(&scope, Some(&outcome)))
            .await
            .unwrap();
        let prior = store
            .begin_audit("/demo", &parent.id, &pending)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prior.result, Some(outcome));
        let raw = serde_json::to_string(&prior.message).unwrap();
        assert!(raw.contains("delegation.delegate") && raw.contains("completed"));
        assert!(!raw.contains("private task") && !raw.contains(&token));
    }

    #[tokio::test]
    async fn root_budget_reserves_capacity_for_cancel() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let root = thread(&store, "/demo", None).await;
        let child = thread(&store, "/demo", Some(&root)).await;
        let reserve = |name, scope: &ThreadSummary| {
            Audit::pending(uuid::Uuid::new_v4().to_string(), name, &json!({}))
                .entry(&SessionScope::from(scope), None)
        };
        for _ in 0..MAX_ROOT_OPERATIONS {
            assert!(store
                .begin_audit("/demo", &root.id, &reserve("send_message", &child))
                .await
                .unwrap()
                .is_none());
        }
        assert!(store
            .begin_audit("/demo", &root.id, &reserve("delegate", &root))
            .await
            .is_err());
        assert!(store
            .begin_audit("/demo", &root.id, &reserve("cancel", &root))
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn rate_limit_is_scoped_to_the_session_and_expires() {
        let scope = SessionScope {
            project: "/demo".into(),
            parent: "parent".into(),
            provider: AgentProviderId::Codex,
        };
        let session = Session::new(scope.clone());
        let start = Instant::now();
        for _ in 0..MAX_CALLS_PER_MINUTE {
            session.check_rate(start).await.unwrap();
        }
        assert!(session.check_rate(start).await.is_err());
        assert!(Session::new(scope).check_rate(start).await.is_ok());
        assert!(session
            .check_rate(start + Duration::from_secs(60))
            .await
            .is_ok());
    }
}
