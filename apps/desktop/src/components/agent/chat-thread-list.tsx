"use client";

import { CaretDown, CaretRight, DotsThree } from "@phosphor-icons/react";
import { memo, startTransition, useCallback, useMemo, useOptimistic, useState } from "react";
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

type UpdateThread = (id: string, patch: { title?: string; archived?: boolean }) => void;

const ChatThreadRow = memo(function ChatThreadRow({
  thread,
  depth,
  canCollapse,
  collapsed,
  active,
  onToggle,
  onSelect,
  onUpdate,
}: {
  thread: ThreadSummary;
  depth: number;
  canCollapse: boolean;
  collapsed: boolean;
  active: boolean;
  onToggle: (id: string) => void;
  onSelect: (thread: ThreadSummary) => void;
  onUpdate: UpdateThread;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const title = thread.title || "Untitled thread";
  const lineage = threadLineageLabel(thread);
  const status = thread.archived ? "Archived" : threadStatusLabel(thread);
  const updated = formatRelativeTime(thread.updatedAt);
  const save = (value: string) => {
    const title = value.trim();
    if (title && title !== thread.title) onUpdate(thread.id, { title });
    setEditing(false);
  };

  return (
    <div
      style={{ marginLeft: `${Math.min(depth, 2) * 8}px` }}
      className={depth ? "border-l border-border pl-1" : ""}
    >
      <div
        className={`relative flex items-start rounded-lg ${active ? "bg-accent-soft" : "hover:bg-subtle"}`}
      >
        {canCollapse && (
          <button
            type="button"
            aria-label={`${collapsed ? "Expand" : "Collapse"} ${title}`}
            aria-expanded={!collapsed}
            onClick={() => onToggle(thread.id)}
            className="absolute left-0 top-1.5 rounded p-1 hover:bg-panel"
          >
            {collapsed ? <CaretRight size={12} /> : <CaretDown size={12} />}
          </button>
        )}
        {editing ? (
          <input
            ref={(element) => {
              if (element) {
                element.focus();
                element.select();
              }
            }}
            aria-label="Thread title"
            className={`my-1 mr-9 min-w-0 flex-1 rounded border border-border bg-panel px-1 text-xs ${canCollapse ? "ml-5" : "ml-1"}`}
            defaultValue={thread.title}
            onBlur={(event) => save(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                event.stopPropagation();
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            aria-label={title}
            aria-current={active ? "true" : undefined}
            onClick={() => onSelect(thread)}
            className={`flex min-w-0 flex-1 gap-1 rounded-lg py-1.5 pr-9 text-left ${canCollapse ? "pl-5" : "pl-1.5"}`}
          >
            <ProviderIcon providerId={thread.providerId} className="size-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-xs font-medium">{title}</span>
              <span className="block truncate text-[10px] text-muted" title={updated}>
                {lineage && `${lineage} · `}
                {status} · {updated}
              </span>
            </span>
          </button>
        )}
        <ToolbarMenu
          label={`Actions for ${title}`}
          trigger={<DotsThree className="size-4" weight="bold" aria-hidden="true" />}
          open={menuOpen}
          onOpenChange={setMenuOpen}
          className="absolute right-0 top-1 [&>[role=menu]]:w-32"
          triggerClassName="h-7"
          items={[
            { id: "rename", label: "Rename", onSelect: () => setEditing(true) },
            {
              id: "archive",
              label: thread.archived ? "Restore" : "Archive",
              onSelect: () => onUpdate(thread.id, { archived: !thread.archived }),
            },
          ]}
        />
      </div>
    </div>
  );
});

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
  onSelect: (thread: ThreadSummary) => void;
  onUpdate: UpdateThread;
}) {
  const search = useThreadSearch(projectPath);
  const { query, includeArchived } = search;
  const searching = Boolean(query.trim());
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [highlightedId, setHighlightedId] = useOptimistic(activeId);
  const select = useCallback(
    (thread: ThreadSummary) => {
      startTransition(() => {
        setHighlightedId(thread.id);
        onSelect(thread);
      });
    },
    [onSelect, setHighlightedId],
  );
  const lineage = useMemo(
    () =>
      buildThreadLineage(
        filterThreadsForSearch(threads, query, includeArchived),
        searching ? undefined : collapsed,
        includeArchived,
      ),
    [threads, query, includeArchived, searching, collapsed],
  );
  const toggle = useCallback((id: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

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
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onNew()}>
          New thread
        </button>
      </div>
      <ThreadSearchControls search={search} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {lineage.length === 0 && (
          <p className="px-1 py-3 text-xs text-muted">
            {searching ? "No matching titles." : "No threads to show."}
          </p>
        )}
        {lineage.map(({ thread, depth, hasChildren }) => (
          <ChatThreadRow
            key={thread.id}
            thread={thread}
            depth={depth}
            canCollapse={hasChildren && !searching}
            collapsed={collapsed.has(thread.id)}
            active={thread.id === highlightedId}
            onToggle={toggle}
            onSelect={select}
            onUpdate={onUpdate}
          />
        ))}
        <ThreadMessageResults
          search={search}
          threads={filterThreadsForSearch(threads, "", includeArchived)}
          onSelect={onSelectMessage}
        />
      </div>
    </aside>
  );
}
