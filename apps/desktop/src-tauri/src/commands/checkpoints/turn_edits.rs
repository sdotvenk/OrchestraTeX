use super::super::agent::types::{AgentMessage, AgentPart, AgentProviderId};
use super::{recorded_edit_path, run_git_env, TempIndexGuard};
use serde_json::Value;
use std::collections::BTreeMap;

const UNATTRIBUTED: &str =
    "Cannot safely revert this turn because the provider did not record complete text edits";
const UNSUPPORTED: &str =
    "Turn revert supports existing UTF-8 text files only. Added, deleted, renamed, binary and special files require manual review.";

#[derive(PartialEq)]
enum Edit<'a> {
    Replace {
        old: &'a str,
        new: &'a str,
        all: bool,
    },
    Full {
        old: &'a str,
        new: &'a str,
    },
}

fn field<'a>(value: &'a Value, name: &str) -> Result<&'a str, String> {
    value[name].as_str().ok_or_else(|| UNATTRIBUTED.into())
}

fn replacements<'a>(input: &'a Value) -> Result<Edit<'a>, String> {
    let old = field(input, "old_string")?;
    if old.is_empty() {
        return Err(UNATTRIBUTED.into());
    }
    Ok(Edit::Replace {
        old,
        new: field(input, "new_string")?,
        all: input["replace_all"].as_bool().unwrap_or(false),
    })
}

async fn regular_blob(dir: &str, tree: &str, path: &str) -> Result<(String, String), String> {
    let entry = run_git_env(
        dir,
        &["--literal-pathspecs", "ls-tree", "-z", tree, "--", path],
        &[],
    )
    .await?;
    let (entry, found) = entry
        .strip_suffix('\0')
        .and_then(|entry| entry.split_once('\t'))
        .ok_or(UNSUPPORTED)?;
    let fields: Vec<_> = entry.split(' ').collect();
    match fields.as_slice() {
        [mode @ ("100644" | "100755"), "blob", oid] if found == path => {
            Ok(((*mode).into(), (*oid).into()))
        }
        _ => Err(UNSUPPORTED.into()),
    }
}

async fn read_text(dir: &str, oid: &str) -> Result<String, String> {
    let output = super::super::git::checkout_git_command(dir)
        .args(["cat-file", "blob", oid])
        .current_dir(dir)
        .output()
        .await
        .map_err(|error| error.to_string())?;
    if !output.status.success() || output.stdout.contains(&0) {
        return Err(UNSUPPORTED.into());
    }
    String::from_utf8(output.stdout).map_err(|_| UNSUPPORTED.into())
}

async fn replay<'a>(
    dir: &str,
    before: &str,
    after: &str,
    files: BTreeMap<String, Vec<Edit<'a>>>,
) -> Result<String, String> {
    if files.is_empty() {
        return Err(UNATTRIBUTED.into());
    }
    let index = TempIndexGuard::new();
    let index_path = index.path_str();
    let env = [("GIT_INDEX_FILE", index_path.as_str())];
    run_git_env(dir, &["read-tree", before], &env).await?;
    for (path, edits) in files {
        let (before_mode, before_oid) = regular_blob(dir, before, &path).await?;
        let (after_mode, after_oid) = regular_blob(dir, after, &path).await?;
        if before_mode != after_mode {
            return Err(UNSUPPORTED.into());
        }
        let mut text = read_text(dir, &before_oid).await?;
        for edit in edits {
            text = match edit {
                Edit::Replace { old, new, all } if text.contains(old) && (all || text.matches(old).count() == 1) => {
                    text.replace(old, new)
                }
                Edit::Full { old, new } if text == old => new.to_owned(),
                _ => return Err(format!("Cannot attribute edits to {path}: the recorded input differs from the reconstructed file. Another writer may have changed it during the turn.")),
            };
        }
        if text != read_text(dir, &after_oid).await? {
            return Err(format!("Cannot attribute edits to {path}: the ending checkpoint differs from the recorded edits. Another writer may have changed it during the turn."));
        }
        run_git_env(
            dir,
            &[
                "update-index",
                "--cacheinfo",
                &format!("{before_mode},{after_oid},{path}"),
            ],
            &env,
        )
        .await?;
    }
    Ok(run_git_env(dir, &["write-tree"], &env).await?.trim().into())
}

pub(super) async fn attribute_text_edits<'a>(
    dir: &str,
    before: &str,
    after: &str,
    messages: impl Iterator<Item = &'a AgentMessage>,
) -> Result<String, String> {
    let mut files = BTreeMap::<String, Vec<Edit<'a>>>::new();
    let mut native_writes = BTreeMap::<String, Vec<Edit<'a>>>::new();
    let mut path_only = Vec::new();
    for message in messages {
        for part in &message.parts {
            let AgentPart::Tool {
                id,
                tool,
                status,
                input,
                file_path,
                ..
            } = part
            else {
                continue;
            };
            let tool = tool.to_ascii_lowercase();
            if status != "completed"
                || !matches!(
                    tool.as_str(),
                    "edit" | "multiedit" | "write" | "delete" | "move" | "rename" | "notebookedit"
                )
            {
                continue;
            }
            if matches!(tool.as_str(), "delete" | "move" | "rename" | "notebookedit") {
                return Err(UNSUPPORTED.into());
            }
            match message.provider_id {
                Some(AgentProviderId::Claude) => {
                    let path = recorded_edit_path(dir, file_path.as_deref().ok_or(UNATTRIBUTED)?)?;
                    let edits = files.entry(path).or_default();
                    match tool.as_str() {
                        "edit" => edits.push(replacements(input)?),
                        "multiedit" => {
                            for edit in input["edits"].as_array().ok_or(UNATTRIBUTED)? {
                                edits.push(replacements(edit)?);
                            }
                        }
                        "write" => edits.push(Edit::Full {
                            old: field(input, "_orchestraOriginalFile")?,
                            new: field(input, "content")?,
                        }),
                        _ => return Err(UNATTRIBUTED.into()),
                    }
                }
                Some(
                    AgentProviderId::Antigravity
                    | AgentProviderId::CustomAcp
                    | AgentProviderId::Grok
                    | AgentProviderId::OpenCode,
                ) => {
                    let Some(diffs) = input["_orchestraDiffs"]
                        .as_array()
                        .filter(|diffs| !diffs.is_empty())
                    else {
                        path_only.push(recorded_edit_path(
                            dir,
                            file_path.as_deref().ok_or(UNATTRIBUTED)?,
                        )?);
                        continue;
                    };
                    let records = if id.starts_with("acp_write_") {
                        &mut native_writes
                    } else {
                        &mut files
                    };
                    for diff in diffs {
                        let path = recorded_edit_path(dir, field(diff, "path")?)?;
                        let old = field(diff, "oldText").map_err(|_| UNSUPPORTED.to_owned())?;
                        let new = field(diff, "newText")?;
                        records
                            .entry(path)
                            .or_default()
                            .push(Edit::Full { old, new });
                    }
                }
                _ => return Err(UNATTRIBUTED.into()),
            }
        }
    }
    if path_only
        .iter()
        .any(|path| !native_writes.contains_key(path))
    {
        return Err(UNATTRIBUTED.into());
    }
    for (path, writes) in native_writes {
        if files.get(&path).is_some_and(|diffs| *diffs != writes) {
            return Err(format!("Cannot attribute edits to {path}: reported diffs disagree with the recorded ACP writes."));
        }
        files.insert(path, writes);
    }
    replay(dir, before, after, files).await
}

#[cfg(test)]
mod tests {
    use super::super::{reverse_tree_delta, write_working_tree_to_temp_index};
    use super::*;
    use crate::commands::agent::acp::parse_acp_tool_call;
    use serde_json::json;

    const BEFORE: &str = "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";
    const AFTER: &str = "one\nagent\nthree\nfour\nfive\nsix\nseven\neight\nnine\n";

    fn completed_edit(provider: AgentProviderId) -> AgentMessage {
        let part = if provider == AgentProviderId::Claude {
            serde_json::from_value(json!({
                "type": "tool", "id": "tool_1", "callId": "1", "tool": "Edit",
                "status": "completed", "filePath": "main.tex",
                "input": {"old_string": "two", "new_string": "agent"}
            }))
            .unwrap()
        } else {
            parse_acp_tool_call(&json!({
                "toolCallId": "1", "kind": "edit", "status": "completed",
                "content": [{"type": "diff", "path": "main.tex", "oldText": BEFORE, "newText": AFTER}]
            })).unwrap()
        };
        AgentMessage {
            id: "assistant".into(),
            role: "assistant".into(),
            provider_id: Some(provider),
            created_at: 0,
            completed_at: Some(1),
            parts: vec![part],
            model: None,
            changed_files: vec!["main.tex".into()],
            error: None,
            display_text: None,
            display_label: None,
        }
    }

    async fn snapshot(dir: &str, main: &str) -> String {
        tokio::fs::write(std::path::Path::new(dir).join("main.tex"), main)
            .await
            .unwrap();
        write_working_tree_to_temp_index(dir, &TempIndexGuard::new())
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn recorded_provider_edits_reverse_only_attributed_text() {
        let repo = tempfile::tempdir().unwrap();
        let dir = repo.path().to_str().unwrap();
        run_git_env(dir, &["init"], &[]).await.unwrap();
        let before = snapshot(dir, BEFORE).await;
        tokio::fs::write(repo.path().join("other.tex"), "unrelated during turn")
            .await
            .unwrap();
        let after = snapshot(dir, AFTER).await;
        let current = snapshot(dir, &AFTER.replace("nine", "later edit")).await;
        for provider in [
            AgentProviderId::Claude,
            AgentProviderId::Antigravity,
            AgentProviderId::CustomAcp,
        ] {
            let message = completed_edit(provider);
            let attributed = attribute_text_edits(dir, &before, &after, std::iter::once(&message))
                .await
                .unwrap();
            let target = reverse_tree_delta(dir, &before, &attributed, &current)
                .await
                .unwrap();
            assert_eq!(
                run_git_env(dir, &["show", &format!("{target}:main.tex")], &[])
                    .await
                    .unwrap(),
                BEFORE.replace("nine", "later edit")
            );
            assert_eq!(
                run_git_env(dir, &["show", &format!("{target}:other.tex")], &[])
                    .await
                    .unwrap(),
                "unrelated during turn"
            );
        }
    }

    #[tokio::test]
    async fn refuses_a_concurrent_write_on_an_attributed_file_and_a_later_conflict() {
        let repo = tempfile::tempdir().unwrap();
        let dir = repo.path().to_str().unwrap();
        run_git_env(dir, &["init"], &[]).await.unwrap();
        let before = snapshot(dir, BEFORE).await;
        let mixed = snapshot(dir, &AFTER.replace("nine", "concurrent")).await;
        let after = snapshot(dir, AFTER).await;
        let conflict = snapshot(dir, &AFTER.replace("agent", "later overlap")).await;
        for provider in [
            AgentProviderId::Claude,
            AgentProviderId::Antigravity,
            AgentProviderId::CustomAcp,
        ] {
            let message = completed_edit(provider);
            let error = attribute_text_edits(dir, &before, &mixed, std::iter::once(&message))
                .await
                .unwrap_err();
            assert!(error.contains("Another writer"));
            let attributed = attribute_text_edits(dir, &before, &after, std::iter::once(&message))
                .await
                .unwrap();
            assert!(reverse_tree_delta(dir, &before, &attributed, &conflict)
                .await
                .unwrap_err()
                .contains("conflicts"));
        }
        assert_eq!(
            tokio::fs::read_to_string(repo.path().join("main.tex"))
                .await
                .unwrap(),
            AFTER.replace("agent", "later overlap")
        );
    }
    #[tokio::test]
    async fn acp_write_requires_its_observed_preimage_and_refuses_added_files() {
        let repo = tempfile::tempdir().unwrap();
        let dir = repo.path().to_str().unwrap();
        run_git_env(dir, &["init"], &[]).await.unwrap();
        let missing = write_working_tree_to_temp_index(dir, &TempIndexGuard::new())
            .await
            .unwrap();
        let before = snapshot(dir, BEFORE).await;
        let after = snapshot(dir, AFTER).await;
        let mut message = completed_edit(AgentProviderId::CustomAcp);
        let write_part = |old_text: &str| {
            serde_json::from_value::<AgentPart>(json!({
                "type": "tool", "id": "acp_write_1", "callId": "acp_write_1", "tool": "write",
                "status": "completed", "filePath": "main.tex",
                "input": {"_orchestraDiffs": [{"path": "main.tex", "oldText": old_text, "newText": AFTER}]}
            })).unwrap()
        };
        message.parts.push(write_part(BEFORE));
        assert_eq!(
            attribute_text_edits(dir, &before, &after, std::iter::once(&message))
                .await
                .unwrap(),
            after
        );
        assert!(
            attribute_text_edits(dir, &missing, &after, std::iter::once(&message))
                .await
                .unwrap_err()
                .contains("Added, deleted, renamed, binary")
        );

        message.parts = vec![write_part("concurrent edit before the ACP write")];
        assert!(
            attribute_text_edits(dir, &before, &after, std::iter::once(&message))
                .await
                .unwrap_err()
                .contains("Another writer")
        );
    }
}
