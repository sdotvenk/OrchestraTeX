"use client";

import { CaretDown, CaretRight } from "@phosphor-icons/react";
import { useState } from "react";
import { buildThreadLineage } from "@/lib/agent/thread-lineage";
import type { ThreadSummary } from "@/lib/agent/types";
import { ProviderIcon } from "./icons";
import { formatRelativeTime } from "./utils";

export function ChatThreadList({
  threads,
  activeId,
  onNew,
  onSelect,
  onUpdate,
}: {
  threads: ThreadSummary[];
  activeId?: string;
  onNew: () => void;
  onSelect: (id: string) => void;
  onUpdate: (id: string, patch: { title?: string; archived?: boolean }) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const save = (id: string) => {
    if (title.trim()) onUpdate(id, { title: title.trim() });
    setEditingId(null);
  };
  return (
    <aside className="ox-frame w-[230px] shrink-0 overflow-auto p-3" aria-label="Project threads">
      <div className="flex items-center justify-between">
        <h2 id="chat-project-threads" tabIndex={-1} className="text-sm font-semibold">
          Chat threads
        </h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onNew}>
          New
        </button>
      </div>
      {buildThreadLineage(threads, collapsed).map(({ thread, depth, hasChildren }) => (
        <div
          key={thread.id}
          style={{ marginLeft: `${Math.min(depth, 6) * 12}px` }}
          className={depth ? "border-l border-border pl-1" : ""}
        >
          <div
            className={`rounded-lg p-1 ${thread.id === activeId ? "bg-accent-soft" : "hover:bg-subtle"}`}
          >
            <div className="flex items-center gap-1">
              {hasChildren ? (
                <button
                  type="button"
                  aria-label={`${collapsed.has(thread.id) ? "Expand" : "Collapse"} ${thread.title}`}
                  aria-expanded={!collapsed.has(thread.id)}
                  onClick={() =>
                    setCollapsed((previous) => {
                      const next = new Set(previous);
                      if (next.has(thread.id)) next.delete(thread.id);
                      else next.add(thread.id);
                      return next;
                    })
                  }
                  className="shrink-0 rounded p-1 hover:bg-panel"
                >
                  {collapsed.has(thread.id) ? <CaretRight size={12} /> : <CaretDown size={12} />}
                </button>
              ) : (
                <span className="w-5 shrink-0" />
              )}
              <ProviderIcon providerId={thread.providerId} className="size-4 shrink-0" />
              {editingId === thread.id ? (
                <input
                  aria-label="Thread title"
                  className="min-w-0 w-full rounded border border-border bg-panel px-1 text-xs"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  onBlur={() => save(thread.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") save(thread.id);
                    if (event.key === "Escape") setEditingId(null);
                  }}
                />
              ) : (
                <button
                  type="button"
                  aria-current={thread.id === activeId ? "true" : undefined}
                  onClick={() => onSelect(thread.id)}
                  className="min-w-0 flex-1 truncate text-left text-xs font-medium"
                >
                  {thread.title}
                </button>
              )}
            </div>
            <div className="ml-6 flex items-center gap-1 text-[10px] text-muted">
              <span>
                {thread.status === "running"
                  ? "Running"
                  : thread.status === "waiting_input"
                    ? "Waiting"
                    : thread.status === "error"
                      ? "Error"
                      : "Done"}{" "}
                · {formatRelativeTime(thread.updatedAt)}
              </span>
              <button
                type="button"
                className="ml-auto hover:text-foreground"
                onClick={() => {
                  setTitle(thread.title);
                  setEditingId(thread.id);
                }}
                aria-label={`Rename ${thread.title}`}
              >
                Rename
              </button>
              <button
                type="button"
                className="hover:text-foreground"
                onClick={() => onUpdate(thread.id, { archived: true })}
                aria-label={`Archive ${thread.title}`}
              >
                Archive
              </button>
            </div>
          </div>
        </div>
      ))}
    </aside>
  );
}
