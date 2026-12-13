use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use super::orchestration::{self, DispatchClaim, Session};
use super::types::{
    AgentProviderId, AgentStreamEvent, AttachmentInput, InteractionMode, RuntimeMode, ThreadSummary,
};
use super::{dispatch_message_in_thread, worktree, AgentManagerState};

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
    pub separate_copy: bool,
    pub queue: Option<super::QueuedTarget>,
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
            "starting" | "running" | "retry" => Self::Working,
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
    parent.provider_id.require_enabled()?;
    child.provider_id.require_enabled()?;
    if matches!(child.provider_id, AgentProviderId::CustomAcp)
        && (child.runtime_mode != RuntimeMode::FullAccess
            || child.interaction_mode == InteractionMode::Plan)
    {
        return Err(
            "Custom ACP cannot enforce the inherited workspace or Plan restrictions.".into(),
        );
    }
    if parent.provider_id == AgentProviderId::Codex
        && child.provider_id == AgentProviderId::Claude
        && (child.runtime_mode != RuntimeMode::FullAccess
            || child.interaction_mode == InteractionMode::Plan)
    {
        return Err("Claude cannot enforce the parent's Codex workspace restrictions.".into());
    }
    if parent.provider_id == AgentProviderId::Claude
        && parent.runtime_mode == RuntimeMode::ApprovalRequired
        && child.provider_id == AgentProviderId::Codex
        && child.interaction_mode != InteractionMode::Plan
    {
        return Err(
            "Codex workspace edits cannot inherit Claude's edit approval requirement.".into(),
        );
    }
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

fn requires_provider_approval(
    parent: &ThreadSummary,
    task: &DelegateTask,
    autonomous: bool,
) -> bool {
    let provider_changed = task.provider_id != parent.provider_id;
    (autonomous
        && (provider_changed
            || task.model != parent.model
            || task.reasoning_effort != parent.reasoning_effort))
        || (provider_changed
            && task.runtime_mode.unwrap_or(parent.runtime_mode) == RuntimeMode::FullAccess)
}

/// Create a child in its parent's checkout and dispatch the prepared brief.
/// Once a child is created, return its identity even if the first turn fails.
pub async fn delegate_task(app: &AppHandle, task: DelegateTask) -> Result<ChildResult, String> {
    delegate(app, task, None).await
}

pub(super) async fn delegate_as_agent(
    app: &AppHandle,
    session: &Session,
    task: DelegateTask,
) -> Result<ChildResult, String> {
    delegate(app, task, Some(session)).await
}

async fn delegate(
    app: &AppHandle,
    task: DelegateTask,
    session: Option<&Session>,
) -> Result<ChildResult, String> {
    if task.brief.trim().is_empty() && task.attachments.as_ref().is_none_or(Vec::is_empty) {
        return Err("Delegation brief cannot be empty".to_string());
    }
    let project_path = crate::commands::fs::require_open_project(&app.state(), &task.project_path)?;
    let state = app.state::<AgentManagerState>();
    task.provider_id.require_enabled()?;
    let store = state.get_store(app).await?;
    let queue_id = task
        .queue
        .as_ref()
        .map(super::QueuedTarget::message_id)
        .transpose()?;
    let queued_child = || async {
        let Some(id) = queue_id else { return Ok(None) };
        let Some(summary) = store
            .get_thread_summary(&project_path, &id.to_string())
            .await?
        else {
            return Ok(None);
        };
        if summary.parent_thread_id.as_deref() != Some(task.parent_thread_id.as_str()) {
            return Err("Queue identifier already belongs to another thread.".to_string());
        }
        Ok::<_, String>(Some(ChildResult {
            status: ChildStatus::from(&summary),
            summary,
            dispatch_error: None,
        }))
    };
    if let Some(child) = queued_child().await? {
        return Ok(child);
    }
    let approved_settings = store
        .get_thread_summary(&project_path, &task.parent_thread_id)
        .await?
        .ok_or("Parent thread is unavailable.")?;
    let generation = state
        .lifecycle_generation
        .load(std::sync::atomic::Ordering::Relaxed);
    if task.separate_copy && (session.is_some() || approved_settings.workspace_path.is_some()) {
        return Err("A separate copy can only be requested from the main project.".into());
    }
    let requested_runtime = task.runtime_mode.unwrap_or(approved_settings.runtime_mode);
    let mut requested = approved_settings.clone();
    requested.provider_id = task.provider_id;
    requested.runtime_mode = requested_runtime;
    requested.interaction_mode = task
        .interaction_mode
        .unwrap_or(approved_settings.interaction_mode);
    validate_child_settings(&approved_settings, &requested)?;

    if task.separate_copy
        || requires_provider_approval(&approved_settings, &task, session.is_some())
    {
        let _approval = state
            .orchestration
            .provider_approval
            .try_lock()
            .map_err(|_| "Another delegated provider approval is pending.")?;
        let provider = format!("Provider: {}", task.provider_id.display_name());
        let model = format!(
            "Model: {}",
            task.model.as_deref().unwrap_or("Provider default")
        );
        let effort = format!(
            "Effort: {}",
            task.reasoning_effort
                .as_deref()
                .unwrap_or("Provider default")
        );
        let access = format!("Runtime mode: {requested_runtime:?}");
        let dialog = crate::commands::util::approval_dialog(
            app,
            "Allow this delegated task to use the requested provider settings?",
            &[
                &provider,
                &model,
                &effort,
                &access,
                if task.separate_copy {
                    "Checkout: Separate copy"
                } else {
                    approved_settings.effective_workspace_path()
                },
            ],
        )?
        .title("Approve delegated provider")
        .buttons(tauri_plugin_dialog::MessageDialogButtons::YesNo);
        let (tx, rx) = tokio::sync::oneshot::channel();
        dialog.show(move |approved| {
            let _ = tx.send(approved);
        });
        if tokio::time::timeout(std::time::Duration::from_secs(30), rx)
            .await
            .ok()
            .and_then(Result::ok)
            != Some(true)
        {
            return Err("Delegated provider settings were declined.".into());
        }
    }

    let _lifecycle = state.lifecycle.read().await;
    crate::commands::fs::require_open_project(&app.state(), &project_path)?;
    if generation
        != state
            .lifecycle_generation
            .load(std::sync::atomic::Ordering::Relaxed)
    {
        return Err("The delegation was interrupted. Try again from the open thread.".into());
    }
    let policy = state.orchestration.policy.lock().await;
    if let Some(child) = queued_child().await? {
        return Ok(child);
    }
    let parent_guard =
        worktree::acquire_thread_lock(&state.worktree_locks, &project_path, &task.parent_thread_id)
            .await;
    let parent = store
        .get_thread(&project_path, &task.parent_thread_id)
        .await?
        .ok_or_else(|| format!("Parent thread '{}' not found", task.parent_thread_id))?;

    if let Some(request) = &task.queue {
        request.validate_checkout(&parent.summary)?;
    }
    store.workspace_root(&project_path, &parent.summary)?;
    if parent.summary.archived {
        return Err("Open an active thread to delegate.".into());
    }
    let threads = store.list_threads(&project_path).await?;
    orchestration::validate_spawn(&threads, &parent.summary)?;
    if let Some(session) = session {
        session.require_current()?;
        orchestration::authorize_parent(&threads, &session.scope, true)?;
    }
    if parent.summary.provider_id != approved_settings.provider_id
        || parent.summary.model != approved_settings.model
        || parent.summary.reasoning_effort != approved_settings.reasoning_effort
        || parent.summary.runtime_mode != approved_settings.runtime_mode
        || parent.summary.interaction_mode != approved_settings.interaction_mode
        || parent.summary.workspace_path != approved_settings.workspace_path
    {
        return Err("Parent settings changed during delegation. Try again.".into());
    }

    let runtime_mode = task.runtime_mode.unwrap_or(parent.summary.runtime_mode);
    let interaction_mode = task
        .interaction_mode
        .unwrap_or(parent.summary.interaction_mode);
    let mut child_settings = parent.summary.clone();
    child_settings.provider_id = task.provider_id;
    child_settings.runtime_mode = runtime_mode;
    child_settings.interaction_mode = interaction_mode;
    validate_child_settings(&parent.summary, &child_settings)?;
    if runtime_mode == RuntimeMode::FullAccess && !parent.full_access_approved {
        return Err("A child thread cannot have more access than its parent.".to_string());
    }

    let mut summary = store
        .create_thread_with_status(
            project_path.clone(),
            task.provider_id,
            task.model,
            task.reasoning_effort,
            interaction_mode,
            runtime_mode,
            task.title,
            Some(&parent.summary),
            "starting",
            queue_id,
        )
        .await?
        .summary;
    if task.separate_copy {
        summary = match worktree::create_worktree_core(
            None,
            &store,
            &state.worktree_locks,
            &project_path,
            &summary.id,
        )
        .await
        {
            Ok(summary) => summary,
            Err(error) => {
                store.delete_thread(&project_path, &summary.id).await?;
                return Err(error);
            }
        };
    }
    drop(parent_guard);
    drop(policy);

    let _ = app.emit_to(
        "main",
        "agent-event",
        AgentStreamEvent::ThreadUpdated {
            thread: summary.clone(),
        },
    );

    let _turn_guard =
        worktree::acquire_thread_lock(&state.turn_start_locks, &project_path, &summary.id).await;
    let dispatch_error = dispatch_message_in_thread(
        app.clone(),
        state.clone(),
        project_path.clone(),
        summary.id.clone(),
        task.brief,
        task.attachments,
        None,
        task.display_text,
        task.display_label,
        None,
        Some(DispatchClaim::Reserved {
            session,
            parent: &task.parent_thread_id,
        }),
        None,
    )
    .await
    .err();

    let child = if dispatch_error.is_some() {
        // Dispatch can fail before the normal send path records a turn.
        store
            .mutate_thread(&project_path, &summary.id, |child| {
                if child.summary.status == "starting" {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::agent::store::ThreadStore;

    #[tokio::test]
    async fn full_access_and_model_consent_are_bound_to_the_destination() {
        let sandbox = tempfile::tempdir().unwrap();
        let store = ThreadStore::new(sandbox.path().into());
        let parent = store
            .create_thread(
                "/paper".into(),
                AgentProviderId::Claude,
                Some("sonnet".into()),
                Some("low".into()),
                InteractionMode::Default,
                RuntimeMode::FullAccess,
                None,
            )
            .await
            .unwrap()
            .summary;
        let mut task = DelegateTask {
            project_path: parent.project_path.clone(),
            parent_thread_id: parent.id.clone(),
            provider_id: parent.provider_id,
            brief: "Review citations".into(),
            model: parent.model.clone(),
            reasoning_effort: parent.reasoning_effort.clone(),
            interaction_mode: None,
            runtime_mode: None,
            title: None,
            attachments: None,
            display_text: None,
            display_label: None,
            separate_copy: false,
            queue: None,
        };
        assert!(!requires_provider_approval(&parent, &task, true));
        task.reasoning_effort = Some("high".into());
        assert!(requires_provider_approval(&parent, &task, true));
        task.provider_id = AgentProviderId::Codex;
        assert!(requires_provider_approval(&parent, &task, true));
        assert!(requires_provider_approval(&parent, &task, false));
        task.runtime_mode = Some(RuntimeMode::ApprovalRequired);
        assert!(!requires_provider_approval(&parent, &task, false));

        let mut child = parent.clone();
        child.provider_id = AgentProviderId::Antigravity;
        assert_eq!(
            validate_child_settings(&parent, &child).unwrap_err(),
            "This agent provider is disabled."
        );
        let mut restricted_parent = parent.clone();
        restricted_parent.runtime_mode = RuntimeMode::ApprovalRequired;
        child.provider_id = AgentProviderId::Codex;
        child.runtime_mode = RuntimeMode::ApprovalRequired;
        assert!(validate_child_settings(&restricted_parent, &child).is_err());
        child.interaction_mode = InteractionMode::Plan;
        assert!(validate_child_settings(&restricted_parent, &child).is_ok());
        child.provider_id = AgentProviderId::CustomAcp;
        child.runtime_mode = RuntimeMode::ApprovalRequired;
        assert!(validate_child_settings(&parent, &child).is_err());
    }
}
