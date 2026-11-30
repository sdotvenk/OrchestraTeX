"use client";

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { parseUnifiedDiff } from "@/components/editor/history-diff-utils";
import type { CheckpointDiffResult, CheckpointInfo } from "@/components/editor/history-workspace";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { hasPendingAfterCheckpoint, threadTurnCheckpoints } from "@/lib/agent/turn-checkpoints";
import type { AgentThread } from "@/lib/agent/types";
import type { TurnBuilds } from "@/lib/agent/use-turn-builds";
import { TurnBuildChip } from "./turn-build-chip";

const UPDATED_AT_DEBOUNCE_MS = 250;
const AFTER_CHECKPOINT_RETRY_MS = 350;
const MAX_AFTER_CHECKPOINT_RETRIES = 3;

export function ChatTurnDiff({
  thread,
  open = true,
  hasGit,
  scoreTurnId,
  turnBuilds,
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
  turnBuilds?: TurnBuilds;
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
  const turnSelectId = useId();
  const scopeKey = `${dir}:${threadId}`;

  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<CheckpointDiffResult | null>(null);
  const [checkpointError, setCheckpointError] = useState<string | null>(null);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [revertError, setRevertError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [reverting, setReverting] = useState(false);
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
  const buildId =
    turn?.message.id ?? selectedId ?? messages.findLast((message) => message.role === "user")?.id;
  const build = buildId ? turnBuilds?.[buildId] : undefined;

  useEffect(() => {
    if (!open || hasGit === false) {
      wasOpenRef.current = false;
      return;
    }

    // Thread revisions can arrive while the same Diff tab is open.
    void updatedAt;
    void retry;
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
          setCheckpointError(null);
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
          setCheckpointError(String(err));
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
  }, [dir, hasGit, open, retry, scopeKey, status, threadId, updatedAt]);

  useEffect(() => {
    void retry;
    let cancelled = false;
    setDiff(null);
    setDiffError(null);
    setRevertError(null);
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
          if (!cancelled) setDiffError(String(err));
        });
    return () => {
      cancelled = true;
    };
  }, [dir, beforeId, afterId, retry]);

  const files = useMemo(() => parseUnifiedDiff(diff?.diffText ?? ""), [diff]);
  const revert = async () => {
    setConfirm(false);
    if (!turn || reverting) return;
    setReverting(true);
    setRevertError(null);
    setNotice(null);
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
      setNotice("Changes undone. Your previous version was saved.");
      onFilesChanged();
    } catch (err) {
      setRevertError(String(err));
    } finally {
      setReverting(false);
    }
  };
  const error = revertError ?? diffError ?? checkpointError;
  return (
    <div className={open ? "flex-1 min-h-0 flex flex-col text-sm" : "hidden"}>
      {notice && (
        <p role="status" className="px-4 py-2 text-muted">
          {notice}
        </p>
      )}
      {error && (
        <div className="space-y-1 bg-error-bg px-4 py-2 text-xs text-error">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert" className="max-h-28 overflow-auto whitespace-pre-wrap wrap-anywhere">
              {revertError ?? "Couldn’t load the changes."}
            </p>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => {
                if (revertError) setConfirm(true);
                else {
                  setCheckpointError(null);
                  setDiffError(null);
                  setRetry((value) => value + 1);
                }
              }}
            >
              Try again
            </button>
          </div>
          {!revertError && (
            <details>
              <summary className="cursor-pointer">Error details</summary>
              <p className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap wrap-anywhere">
                {error}
              </p>
            </details>
          )}
        </div>
      )}
      {build && build.threadId === threadId && (
        <div className="max-h-[45%] shrink-0 overflow-auto border-b border-border px-4 py-2">
          <TurnBuildChip key={build.messageId} build={build} initiallyOpen={Boolean(scoreTurnId)} />
        </div>
      )}
      {hasGit === false ? (
        <p className="p-4 text-muted">Enable Git to review changes by turn.</p>
      ) : turns.length === 0 ? (
        !checkpointError && (
          <p className="p-4 text-muted">
            {!hasLoaded
              ? "Loading checkpoints…"
              : "Changes appear after an agent edits this project."}
          </p>
        )
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-border">
            <label htmlFor={turnSelectId} className="text-muted">
              Turn
            </label>
            <select
              id={turnSelectId}
              className="min-w-0 flex-1 bg-panel text-foreground"
              value={turn?.message.id ?? ""}
              disabled={reverting}
              onChange={(event) => {
                setNotice(null);
                setSelected(event.target.value);
              }}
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
              disabled={reverting || !diff?.files.length || reverted === turn?.message.id}
              onClick={() => setConfirm(true)}
            >
              {reverting ? "Undoing…" : "Undo turn"}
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
