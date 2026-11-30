"use client";

import { CaretDown, CaretRight, DotsThree } from "@phosphor-icons/react";
import { useState } from "react";
import { ToolbarMenu } from "@/components/ui/toolbar-menu";
import {
  buildThreadLineage,
  threadLineageLabel,
  threadStatusLabel,
} from "@/lib/agent/thread-lineage";
import { filterThreadsForSearch, type MessageSearchHit } from "@/lib/agent/thread-search";
import type { ThreadSummary } from "@/lib/agent/types";
import { ProviderIcon } from "./icons";
import {
  clearThreadSearch,
  ThreadMessageResults,
  ThreadSearchControls,
  useThreadSearch,
} from "./thread-search";
import { formatRelativeTime } from "./utils";

export function ChatThreadList({
  threads,
  projectPath,
  onSelectMessage,
  activeId,
  onNew,
  onSelect,
  onUpdate,
}: {
  threads: ThreadSummary[];
  projectPath: string | null;
  onSelectMessage: (hit: MessageSearchHit) => void;
  activeId?: string;
  onNew: () => void;
  onSelect: (id: string) => void;
  onUpdate: (id: string, patch: { title?: string; archived?: boolean }) => void;
}) {
  const search = useThreadSearch(projectPath);
  const searching = Boolean(search.query.trim());
  const visible = filterThreadsForSearch(threads, search.query, search.includeArchived);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [menuId, setMenuId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const save = (id: string) => {
    if (title.trim()) onUpdate(id, { title: title.trim() });
    setEditingId(null);
  };
  return (
    <aside
      data-thread-rail
      className="ox-frame flex w-[230px] shrink-0 flex-col gap-2 overflow-hidden p-3"
      aria-label="Project threads"
      onKeyDown={(event) => clearThreadSearch(event, search)}
    >
      <div className="flex items-center justify-between">
        <h2 id="chat-project-threads" tabIndex={-1} className="text-sm font-semibold">
          Threads
        </h2>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onNew}>
          New thread
        </button>
      </div>
      <ThreadSearchControls search={search} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {visible.length === 0 && (
          <p className="px-1 py-3 text-xs text-muted">
            {searching ? "No matching titles." : "No threads to show."}
          </p>
        )}
        {buildThreadLineage(visible, searching ? undefined : collapsed, search.includeArchived).map(
          ({ thread, depth, hasChildren }) => (
            <div
              key={thread.id}
              style={{ marginLeft: `${Math.min(depth, 2) * 8}px` }}
              className={depth ? "border-l border-border pl-1" : ""}
            >
              <div
                className={`rounded-lg p-1 ${thread.id === activeId ? "bg-accent-soft" : "hover:bg-subtle"}`}
              >
                <div className="flex items-center gap-1">
                  {hasChildren && !searching ? (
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
                      {collapsed.has(thread.id) ? (
                        <CaretRight size={12} />
                      ) : (
                        <CaretDown size={12} />
                      )}
                    </button>
                  ) : (
                    <span className="w-5 shrink-0" />
                  )}
                  <ProviderIcon providerId={thread.providerId} className="size-4 shrink-0" />
                  {editingId === thread.id ? (
                    <input
                      ref={(element) => {
                        if (element && document.activeElement !== element) {
                          element.focus();
                          element.select();
                        }
                      }}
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
                  <span className="shrink-0 whitespace-nowrap">
                    {threadLineageLabel(thread) && `${threadLineageLabel(thread)} · `}
                    {thread.archived ? "Archived" : threadStatusLabel(thread)}
                  </span>
                  <span className="min-w-0 truncate" title={formatRelativeTime(thread.updatedAt)}>
                    · {formatRelativeTime(thread.updatedAt)}
                  </span>
                  <ToolbarMenu
                    label={`Actions for ${thread.title}`}
                    trigger={<DotsThree className="size-4" weight="bold" aria-hidden="true" />}
                    open={menuId === thread.id}
                    onOpenChange={(open) => setMenuId(open ? thread.id : null)}
                    className="ml-auto [&>[role=menu]]:w-32"
                    triggerClassName="h-7"
                    items={[
                      {
                        id: "rename",
                        label: "Rename",
                        onSelect: () => {
                          setTitle(thread.title);
                          setEditingId(thread.id);
                        },
                      },
                      {
                        id: "archive",
                        label: thread.archived ? "Restore" : "Archive",
                        onSelect: () => onUpdate(thread.id, { archived: !thread.archived }),
                      },
                    ]}
                  />
                </div>
              </div>
            </div>
          ),
        )}
        <ThreadMessageResults
          search={search}
          threads={filterThreadsForSearch(threads, "", search.includeArchived)}
          onSelect={onSelectMessage}
        />
      </div>
    </aside>
  );
}
