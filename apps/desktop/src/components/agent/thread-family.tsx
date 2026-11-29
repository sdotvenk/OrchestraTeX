"use client";

import { useState } from "react";
import { getThreadFamily, threadLineageLabel, threadStatusLabel } from "@/lib/agent/thread-lineage";
import type { ThreadSummary } from "@/lib/agent/types";
import { ProviderIcon } from "./icons";

export function ThreadFamily({
  active,
  threads,
  onOpenThread,
  onStopThread,
  onSteerThread,
}: {
  active: ThreadSummary;
  threads: ThreadSummary[];
  onOpenThread: (thread: ThreadSummary) => void;
  onStopThread?: (id: string) => Promise<void>;
  onSteerThread?: (id: string, message: string) => Promise<void>;
}) {
  const { ancestors, children } = getThreadFamily(active, threads);
  const rows = [...ancestors, active, ...children];
  const [steering, setSteering] = useState<string>();
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<{ id: string; text: string }>();

  async function intervene(id: string, action: () => Promise<void>) {
    setPending(id);
    setFailure(undefined);
    try {
      await action();
      setSteering(undefined);
      setMessage("");
    } catch (error) {
      setFailure({ id, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setPending(undefined);
    }
  }
  return (
    <ul aria-label="Thread family" className="space-y-0.5">
      {rows.map((thread, index) => {
        const current = thread.id === active.id;
        const depth = Math.min(index, ancestors.length + 1, 3);
        const kind = threadLineageLabel(thread);
        const child = thread.parentThreadId === active.id;
        const running = thread.status === "running" || thread.status === "retry";
        const queued = thread.queuedAgentTurns ?? 0;
        const canStop =
          child && onStopThread && (running || thread.status === "waiting_input" || queued > 0);
        const canSteer = child && onSteerThread && running;
        const content = (
          <>
            <ProviderIcon providerId={thread.providerId} className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={thread.title}>
              {thread.title}
            </span>
            {kind && <span className="shrink-0 text-[10px] text-muted">{kind}</span>}
            <span className="shrink-0 text-[10px] text-muted">
              {threadStatusLabel(thread)}
              {queued > 0 && ` · ${queued} queued`}
            </span>
          </>
        );
        const classes = "flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs";
        return (
          <li key={thread.id} style={{ marginInlineStart: depth * 6 }}>
            <div className="flex items-center gap-1">
              {current ? (
                <span aria-current="true" className={`${classes} bg-accent-soft font-medium`}>
                  {content}
                </span>
              ) : (
                <button
                  type="button"
                  className={`${classes} min-w-0 flex-1 hover:bg-subtle`}
                  onClick={() => onOpenThread(thread)}
                >
                  {content}
                </button>
              )}
              {canSteer && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={`Steer ${thread.title}`}
                  aria-expanded={steering === thread.id}
                  disabled={pending !== undefined}
                  onClick={() => {
                    setSteering(steering === thread.id ? undefined : thread.id);
                    setMessage("");
                  }}
                >
                  Steer
                </button>
              )}
              {canStop && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={`Stop ${thread.title}`}
                  disabled={pending !== undefined}
                  onClick={() => void intervene(thread.id, () => onStopThread(thread.id))}
                >
                  Stop
                </button>
              )}
            </div>
            {steering === thread.id && canSteer && (
              <form
                className="mt-1 flex flex-wrap items-center gap-2 px-2 pb-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (message.trim()) {
                    void intervene(thread.id, () => onSteerThread(thread.id, message.trim()));
                  }
                }}
              >
                <input
                  aria-label={`Instructions for ${thread.title}`}
                  placeholder="New instructions"
                  className="min-w-32 flex-1 rounded-md border border-border bg-panel px-2 py-1 text-xs"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                />
                <button
                  type="submit"
                  className="btn btn-secondary btn-sm"
                  disabled={!message.trim() || pending !== undefined}
                >
                  Send instructions
                </button>
              </form>
            )}
            {failure?.id === thread.id && (
              <p role="alert" className="px-2 pb-1 text-xs text-error">
                {failure.text}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
