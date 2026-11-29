use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::orchestration::{self, SessionScope};
use super::types::{
    AgentProviderId, AgentStreamEvent, AttachmentInput, InteractionMode, RuntimeMode, ThreadSummary,
};
use super::{agent_send_message, worktree, AgentManagerState};

pub struct DelegateTask {
    pub project_path: String,
    pub parent_thread_id: String,
    pub provider_id: AgentProviderId,
    pub brief: String,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub interaction_mode: Option<InteractionMode>,
    pub runtime_mode: Option<RuntimeMode>,
    pub title: Option<String>,
    pub attachments: Option<Vec<AttachmentInput>>,
    pub display_text: Option<String>,
    pub display_label: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ChildStatus {
    Ready,
    Working,
    Waiting,
    Done,
    Error,
    Cancelled,
}

impl From<&ThreadSummary> for ChildStatus {
    fn from(summary: &ThreadSummary) -> Self {
        match summary.status.as_str() {
            "running" | "retry" => Self::Working,
            "waiting_input" => Self::Waiting,
            "error" => Self::Error,
            _ if summary.last_turn_cancelled => Self::Cancelled,
            _ if summary.message_count > 0 => Self::Done,
            _ => Self::Ready,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChildResult {
    pub summary: ThreadSummary,
    pub status: ChildStatus,
    pub dispatch_error: Option<String>,
}

fn runtime_mode_rank(mode: RuntimeMode) -> u8 {
    match mode {
        RuntimeMode::ApprovalRequired => 0,
        RuntimeMode::AutoAcceptEdits => 1,
        RuntimeMode::FullAccess => 2,
    }
}

pub(super) fn validate_child_settings(
    parent: &ThreadSummary,
    child: &ThreadSummary,
) -> Result<(), String> {
    if parent.project_path != child.project_path || parent.workspace_path != child.workspace_path {
        return Err("A delegated child must use its parent's checkout.".into());
    }
    if runtime_mode_rank(child.runtime_mode) > runtime_mode_rank(parent.runtime_mode)
        || (parent.interaction_mode == InteractionMode::Plan
            && child.interaction_mode != InteractionMode::Plan)
    {
        return Err("A delegated child cannot have more access than its parent.".into());
    }
    Ok(())
}

/// Create a child in its parent's checkout and dispatch the prepared brief.
/// Once a child is created, return its identity even if the first turn fails.
pub async fn delegate_task(app: &AppHandle, task: DelegateTask) -> Result<ChildResult, String> {
    delegate(app, task, None).await
}

pub(super) async fn delegate_as_agent(
    app: &AppHandle,
    scope: &SessionScope,
    task: DelegateTask,
) -> Result<ChildResult, String> {
    delegate(app, task, Some(scope)).await
}

async fn delegate(
    app: &AppHandle,
    task: DelegateTask,
    scope: Option<&SessionScope>,
) -> Result<ChildResult, String> {
    if task.brief.trim().is_empty() && task.attachments.as_ref().is_none_or(Vec::is_empty) {
        return Err("Delegation brief cannot be empty".to_string());
    }
    let project_path = crate::commands::fs::require_open_project(&app.state(), &task.project_path)?;
    let state = app.state::<AgentManagerState>();
    let policy = state.orchestration.policy.lock().await;
    let parent_guard =
        worktree::acquire_thread_lock(&state.worktree_locks, &project_path, &task.parent_thread_id)
            .await;
    let store = state.get_store(app).await?;
    let parent = store
        .get_thread(&project_path, &task.parent_thread_id)
        .await?
        .ok_or_else(|| format!("Parent thread '{}' not found", task.parent_thread_id))?;

    store.workspace_root(&project_path, &parent.summary)?;
    if parent.summary.archived {
        return Err("Open an active thread to delegate.".into());
    }
    let threads = store.list_threads(&project_path).await?;
    orchestration::validate_spawn(&threads, &parent.summary)?;
    if let Some(scope) = scope {
        orchestration::authorize_parent(&threads, scope, true)?;
    }

    let runtime_mode = task.runtime_mode.unwrap_or(parent.summary.runtime_mode);
    let interaction_mode = task
        .interaction_mode
        .unwrap_or(parent.summary.interaction_mode);
    let mut child_settings = parent.summary.clone();
    child_settings.runtime_mode = runtime_mode;
    child_settings.interaction_mode = interaction_mode;
    validate_child_settings(&parent.summary, &child_settings)?;
    if runtime_mode == RuntimeMode::FullAccess && !parent.full_access_approved {
        return Err("A child thread cannot have more access than its parent.".to_string());
    }

    let summary = store
        .create_thread_with_parent(
            project_path.clone(),
            task.provider_id,
            task.model,
            task.reasoning_effort,
            interaction_mode,
            runtime_mode,
            task.title,
            Some(&parent.summary),
        )
        .await?
        .summary;
    drop(parent_guard);
    drop(policy);

    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: summary.clone(),
        },
    );

    let dispatch_error = agent_send_message(
        app.clone(),
        state,
        project_path.clone(),
        summary.id.clone(),
        task.brief,
        task.attachments,
        None,
        task.display_text,
        task.display_label,
    )
    .await
    .err();

    let child = if dispatch_error.is_some() {
        // Dispatch can fail before the normal send path records a turn.
        store
            .mutate_thread(&project_path, &summary.id, |child| {
                if child.summary.status == "idle" && child.summary.message_count == 0 {
                    child.summary.status = "error".to_string();
                }
            })
            .await?
    } else {
        store.get_thread(&project_path, &summary.id).await?
    };
    let summary = child
        .ok_or_else(|| "Child thread was removed.".to_string())?
        .summary;

    if dispatch_error.is_some() {
        let _ = app.emit_to(
            "main",
            "agent-event",
            AgentStreamEvent::ThreadUpdated {
                thread: summary.clone(),
            },
        );
    }

    Ok(ChildResult {
        status: ChildStatus::from(&summary),
        summary,
        dispatch_error,
    })
}
