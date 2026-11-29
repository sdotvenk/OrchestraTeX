"use client";

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseUnifiedDiff } from "@/components/editor/history-diff-utils";
import type { CheckpointDiffResult, CheckpointInfo } from "@/components/editor/history-workspace";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { hasPendingAfterCheckpoint, threadTurnCheckpoints } from "@/lib/agent/turn-checkpoints";
import type { AgentThread } from "@/lib/agent/types";

const UPDATED_AT_DEBOUNCE_MS = 250;
const AFTER_CHECKPOINT_RETRY_MS = 350;
const MAX_AFTER_CHECKPOINT_RETRIES = 3;

export function ChatTurnDiff({
  thread,
  open = true,
  hasGit,
  scoreTurnId,
  beforeMutation,
  onFilesChanged,
  onPreviewPdf,
  previewBuilding = false,
  onCancelPreview,
}: {
  thread: AgentThread;
  open?: boolean;
  hasGit?: boolean;
  scoreTurnId?: string;
  beforeMutation: (dir: string) => void;
  onFilesChanged: () => void;
  onPreviewPdf?: (dir: string, threadId: string, checkpointId: string) => void;
  previewBuilding?: boolean;
  onCancelPreview?: () => void;
}) {
  const dir = thread.summary.workspacePath ?? thread.summary.projectPath;
  const threadId = thread.summary.id;
  const status = thread.summary.status;
  const updatedAt = thread.summary.updatedAt;
  const messages = thread.messages;
  const scopeKey = `${dir}:${threadId}`;

  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<CheckpointDiffResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [reverted, setReverted] = useState<string | null>(null);

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const wasOpenRef = useRef(false);
  const fetchedKeyRef = useRef<string | null>(null);

  const turns = useMemo(
    () => threadTurnCheckpoints(checkpoints, threadId, messages),
    [checkpoints, threadId, messages],
  );
  const selectedId = selected ?? scoreTurnId;
  const turn = selectedId ? turns.find((item) => item.message.id === selectedId) : turns.at(-1);
  const beforeId = turn?.before.id;
  const afterId = turn?.after.id;
  const hasLoaded = loadedKey === scopeKey;

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }

    // Thread revisions can arrive while the same Diff tab is open.
    void updatedAt;
    const opening = !wasOpenRef.current || fetchedKeyRef.current !== scopeKey;
    wasOpenRef.current = true;
    fetchedKeyRef.current = scopeKey;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retries = 0;

    const loadCheckpoints = () => {
      void invoke<CheckpointInfo[]>("checkpoint_list", { dir })
        .then((result) => {
          if (cancelled) return;
          setCheckpoints(result);
          setLoadedKey(scopeKey);
          setError(null);
          if (
            retries < MAX_AFTER_CHECKPOINT_RETRIES &&
            hasPendingAfterCheckpoint(result, threadId, messagesRef.current, status)
          ) {
            retries += 1;
            timer = setTimeout(loadCheckpoints, AFTER_CHECKPOINT_RETRY_MS);
          }
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setLoadedKey(scopeKey);
          setError(String(err));
        });
    };

    if (opening) {
      loadCheckpoints();
    } else {
      // Coalesce threadUpdated + turnStatus bursts and allow after-checkpoint capture to settle.
      timer = setTimeout(loadCheckpoints, UPDATED_AT_DEBOUNCE_MS);
    }

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [dir, open, scopeKey, status, threadId, updatedAt]);

  useEffect(() => {
    let cancelled = false;
    setDiff(null);
    setError(null);
    if (beforeId && afterId)
      void invoke<CheckpointDiffResult>("checkpoint_diff", {
        dir,
        fromId: beforeId,
        toId: afterId,
      })
        .then((result) => {
          if (!cancelled) setDiff(result);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(String(err));
        });
    return () => {
      cancelled = true;
    };
  }, [dir, beforeId, afterId]);

  const files = useMemo(() => parseUnifiedDiff(diff?.diffText ?? ""), [diff]);
  const revert = async () => {
    setConfirm(false);
    if (!turn) return;
    try {
      beforeMutation(dir);
      const current = await invoke<CheckpointDiffResult>("checkpoint_diff", {
        dir,
        fromId: turn.after.id,
        toId: null,
      });
      beforeMutation(dir);
      await invoke("checkpoint_revert_turn", {
        projectPath: thread.summary.projectPath,
        threadId,
        messageId: turn.message.id,
        expectedWorkingTree: current.workingTree,
      });
      setReverted(turn.message.id);
      setError(null);
      setNotice("Changes undone. Your previous version was saved.");
      onFilesChanged();
    } catch (err) {
      setError(String(err));
    }
  };
  return (
    <div className={open ? "flex-1 min-h-0 flex flex-col text-sm" : "hidden"}>
      {(notice || error) && (
        <p role="status" className="px-4 py-2 text-muted">
          {error ?? notice}
        </p>
      )}
      {turns.length === 0 ? (
        <p className="p-4 text-muted">
          {!hasLoaded
            ? "Loading checkpoints…"
            : hasGit === false
              ? "Enable Git to review changes by turn."
              : "Changes appear after an agent edits this project."}
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-border">
            <label htmlFor="chat-turn-select" className="text-muted">
              Turn
            </label>
            <select
              id="chat-turn-select"
              className="min-w-0 flex-1 bg-panel text-foreground"
              value={turn?.message.id ?? ""}
              onChange={(event) => setSelected(event.target.value)}
            >
              {!turn && <option value="">Turn diff unavailable</option>}
              {turns.map((item) => (
                <option key={item.message.id} value={item.message.id}>
                  {new Date(item.message.createdAt).toLocaleTimeString([], {
                    hour: "numeric",
                    minute: "2-digit",
                    second: "2-digit",
                  })}
                </option>
              ))}
            </select>
            {onPreviewPdf && (
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={!afterId || previewBuilding}
                onClick={() => {
                  if (afterId) onPreviewPdf(dir, threadId, afterId);
                }}
              >
                {previewBuilding ? "Building…" : "Preview PDF"}
              </button>
            )}
            {previewBuilding && onCancelPreview && (
              <button type="button" className="btn btn-sm btn-secondary" onClick={onCancelPreview}>
                Cancel preview
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={!diff?.files.length || reverted === turn?.message.id}
              onClick={() => setConfirm(true)}
            >
              Revert turn
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-auto p-4 space-y-4">
            {!turn && hasLoaded && (
              <p className="text-muted">This turn has no recorded diff yet.</p>
            )}
            {diff && diff.files.length === 0 && (
              <p className="text-muted">No file changes in this turn.</p>
            )}
            {diff?.files.map((file) => {
              const parsed = files.find((item) => item.path === file.path);
              return (
                <section
                  key={file.path}
                  className="border border-border rounded-lg overflow-hidden"
                >
                  <div className="px-3 py-2 bg-subtle font-mono text-xs">
                    {file.path}{" "}
                    <span className="text-muted">
                      +{file.additions} −{file.deletions}
                    </span>
                  </div>
                  {parsed?.hunks.map((hunk) => (
                    <pre
                      key={hunk.id}
                      className="p-3 overflow-x-auto text-xs font-mono whitespace-pre"
                    >
                      {hunk.rawPatch}
                    </pre>
                  ))}
                  {!parsed?.hunks.length && (
                    <p className="p-3 text-muted">Binary or metadata change</p>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}
      {confirm && (
        <ConfirmDialog
          title="Revert turn"
          message="Reverse the recorded edits from this turn? Conflicting changes stop the revert. A safety checkpoint will be saved."
          confirmLabel="Revert turn"
          onConfirm={() => void revert()}
          onCancel={() => setConfirm(false)}
        />
      )}
    </div>
  );
}
