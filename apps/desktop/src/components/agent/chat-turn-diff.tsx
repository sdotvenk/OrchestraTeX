"use client";

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { parseUnifiedDiff } from "@/components/editor/history-diff-utils";
import type { CheckpointDiffResult, CheckpointInfo } from "@/components/editor/history-workspace";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { threadTurnCheckpoints } from "@/lib/agent/turn-checkpoints";
import type { AgentThread } from "@/lib/agent/types";

export function ChatTurnDiff({
  thread,
  beforeMutation,
  onFilesChanged,
}: {
  thread: AgentThread;
  beforeMutation: (dir: string) => void;
  onFilesChanged: () => void;
}) {
  const dir = thread.summary.workspacePath ?? thread.summary.projectPath;
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<CheckpointDiffResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [reverted, setReverted] = useState<string | null>(null);
  const threadId = thread.summary.id;
  const messages = thread.messages;
  const turns = useMemo(
    () => threadTurnCheckpoints(checkpoints, threadId, messages),
    [checkpoints, threadId, messages],
  );
  const turn = turns.find((item) => item.message.id === selected) ?? turns.at(-1);
  const beforeId = turn?.before.id;
  const afterId = turn?.after.id;
  useEffect(() => {
    if (thread.summary.status === "running" || thread.summary.status === "waiting_input") return;
    let cancelled = false;
    void invoke<CheckpointInfo[]>("checkpoint_list", { dir })
      .then((result) => {
        if (!cancelled) setCheckpoints(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [dir, thread.summary.status]);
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
      if (current.files.length)
        throw new Error(
          "The working tree has changed since this turn. Restore it from History instead.",
        );
      beforeMutation(dir);
      await invoke("checkpoint_restore", {
        dir,
        id: turn.before.id,
        expectedWorkingTree: current.workingTree,
      });
      setReverted(turn.message.id);
      onFilesChanged();
      setError("Turn reverted. A safety checkpoint was saved in History.");
    } catch (err) {
      setError(String(err));
    }
  };
  return (
    <div className="flex-1 min-h-0 flex flex-col text-sm">
      {error && (
        <p role="status" className="px-4 py-2 text-muted">
          {error}
        </p>
      )}
      {turns.length === 0 ? (
        <p className="p-4 text-muted">
          No completed turn checkpoints yet. Checkpoints require a Git project.
        </p>
      ) : (
        <>
          <div className="flex items-center gap-2 px-4 py-2 border-b border-border">
            <label htmlFor="chat-turn-select" className="text-muted">
              Turn
            </label>
            <select
              id="chat-turn-select"
              className="min-w-0 flex-1 bg-panel text-foreground"
              value={turn?.message.id ?? ""}
              onChange={(event) => setSelected(event.target.value)}
            >
              {turns.map((item, index) => (
                <option key={item.message.id} value={item.message.id}>
                  Turn {index + 1}
                </option>
              ))}
            </select>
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
          message="Restore the project to its state before this turn? This is available only when the working tree still matches the end of the turn. A safety checkpoint will be saved."
          confirmLabel="Revert turn"
          onConfirm={() => void revert()}
          onCancel={() => setConfirm(false)}
        />
      )}
    </div>
  );
}
