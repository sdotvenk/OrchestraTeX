"use client";

import { useMemo, useState } from "react";
import {
  buildThreadLineage,
  threadLineageLabel,
  threadStatusLabel,
} from "@/lib/agent/thread-lineage";
import {
  filterThreadsForSearch,
  isSearchableThread,
  type MessageSearchHit,
} from "@/lib/agent/thread-search";
import type { AgentProviderId } from "@/lib/agent/types";
import { ProviderIcon } from "./icons";
import {
  type BranchPullRequest,
  getProjectName,
  getProviderMeta,
  type OrchestrationThreadSummary,
} from "./orchestration-types";

import {
  clearThreadSearch,
  ThreadMessageResults,
  ThreadSearchControls,
  useThreadSearch,
} from "./thread-search";

export type ThreadFilterMode = "all" | "running" | "needs_you";

export interface OrchestrationSidebarProps {
  threads: OrchestrationThreadSummary[];
  activeThreadId?: string | null;
  activeProjectPath?: string | null;
  prByThreadId?: Record<string, BranchPullRequest | null | undefined>;
  prByBranch?: Record<string, BranchPullRequest | null | undefined>;
  onOpenThread: (thread: OrchestrationThreadSummary) => void;
  onSelectMessage: (hit: MessageSearchHit) => void;
  onNewThread?: () => void;
  onOpenUsage?: () => void;
  todayUsageByProvider?: Array<{ providerId: AgentProviderId; tokens: number }>;
  className?: string;
}

function formatScheduleTime(runAt?: number | null): string | null {
  if (runAt == null || !Number.isFinite(runAt)) return null;
  const date = new Date(runAt);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function OrchestrationSidebar({
  threads,
  activeThreadId,
  activeProjectPath,
  prByThreadId,
  prByBranch,
  onOpenThread,
  onSelectMessage,
  onNewThread,
  onOpenUsage,
  todayUsageByProvider,
  className = "",
}: OrchestrationSidebarProps) {
  const search = useThreadSearch(activeProjectPath);
  const searching = Boolean(search.query.trim());
  const [filter, setFilter] = useState<ThreadFilterMode>("all");

  const counts = useMemo(() => {
    let running = 0;
    let needsYou = 0;
    for (const thread of threads) {
      if (thread.archived || !isSearchableThread(thread)) continue;
      if (thread.status === "running") running += 1;
      if (thread.status === "waiting_input" || thread.status === "error") needsYou += 1;
    }
    return { running, needsYou };
  }, [threads]);

  const matchesStatus = (thread: OrchestrationThreadSummary) =>
    filter === "all" ||
    (filter === "running" && thread.status === "running") ||
    (filter === "needs_you" && (thread.status === "waiting_input" || thread.status === "error"));
  const filteredThreads = filterThreadsForSearch(
    threads,
    search.query,
    search.includeArchived,
    matchesStatus,
  );

  const grouped = !searching && !search.includeArchived;
  const pinnedThreads = grouped ? filteredThreads.filter((thread) => thread.pinned) : [];
  const scheduledThreads = grouped ? filteredThreads.filter((thread) => thread.schedule) : [];
  const projectGroups = new Map<string, OrchestrationThreadSummary[]>();
  for (const thread of filteredThreads) {
    if (grouped && thread.schedule) continue;
    const group = projectGroups.get(thread.projectPath) ?? [];
    group.push(thread);
    projectGroups.set(thread.projectPath, group);
  }
  const projectPaths = [...projectGroups.keys()].sort((a, b) => {
    if (a === activeProjectPath) return -1;
    if (b === activeProjectPath) return 1;
    return getProjectName(a).localeCompare(getProjectName(b));
  });

  const renderThreadRow = (thread: OrchestrationThreadSummary, depth = 0) => {
    const isActive = thread.id === activeThreadId;
    const provider = getProviderMeta(thread.providerId);
    const status = thread.archived ? "Archived" : threadStatusLabel(thread);
    const lineage = threadLineageLabel(thread);
    const pr =
      prByThreadId?.[thread.id] ??
      (thread.workspaceBranch ? prByBranch?.[thread.workspaceBranch] : undefined);
    const scheduleTime = thread.schedule ? formatScheduleTime(thread.schedule.runAt) : null;

    return (
      <button
        key={thread.id}
        type="button"
        onClick={() => onOpenThread(thread)}
        style={{
          width: `calc(100% - ${Math.min(depth, 3) * 12}px)`,
          marginInlineStart: Math.min(depth, 3) * 12,
        }}
        aria-current={isActive ? "true" : undefined}
        className={`group relative flex items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors w-full ${
          isActive
            ? "bg-[var(--panel)] ring-1 ring-[var(--border)] shadow-xs"
            : "hover:bg-[var(--subtle)]"
        }`}
      >
        {depth > 0 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -left-2.5 top-0 h-4 w-2.5 rounded-bl-md border-b border-l border-[var(--border)]"
          />
        )}
        <span
          aria-hidden="true"
          className="mt-0.5 h-4 w-[3px] shrink-0 rounded-full"
          style={{
            backgroundColor: provider.colorVar,
            opacity: thread.status === "idle" && !isActive ? 0.45 : 1,
          }}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[12.5px] font-medium text-[var(--foreground)]">
              {thread.title || "Untitled thread"}
            </span>
            <span className="ml-auto shrink-0 whitespace-nowrap text-[10.5px] font-medium">
              {status === "Waiting" ? (
                <span className="rounded-full border border-[var(--warn-line)] bg-warn-bg px-1.5 text-[10.5px] font-semibold leading-4 text-warn whitespace-nowrap">
                  {status}
                </span>
              ) : status === "Error" ? (
                <span className="rounded-full border border-[var(--danger)] bg-[var(--danger-bg)] px-1.5 py-0.5 text-[var(--danger)] whitespace-nowrap">
                  {status}
                </span>
              ) : status === "Working" ? (
                <span style={{ color: provider.colorVar }}>{status}</span>
              ) : (
                <span className="text-[var(--muted-foreground)]">
                  {thread.archived ? status : (scheduleTime ?? status)}
                </span>
              )}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-1.5 min-w-0 text-[11px] text-[var(--muted-foreground)]">
            <span className="inline-flex items-center gap-1 shrink-0 whitespace-nowrap">
              <span style={{ color: provider.colorVar }} className="inline-flex shrink-0">
                <ProviderIcon providerId={thread.providerId} className="size-3 shrink-0" />
              </span>
              {provider.label}
            </span>
            {lineage && <span className="shrink-0 whitespace-nowrap">· {lineage}</span>}
            {thread.workspaceBranch && (
              <span className="max-w-[120px] truncate rounded border border-[var(--border)] px-1 font-mono text-[10px] text-[var(--foreground-secondary)]">
                {thread.workspaceBranch}
              </span>
            )}
            {pr && (
              <span className="shrink-0 whitespace-nowrap font-mono text-[10px] text-[var(--ok)]">
                PR #{pr.number}
                {pr.isDraft ? " (draft)" : ""}
              </span>
            )}
          </div>
        </div>
      </button>
    );
  };

  return (
    <aside
      data-thread-rail
      aria-label="Orchestration threads"
      onKeyDown={(event) => clearThreadSearch(event, search)}
      className={`flex h-full w-full min-w-0 flex-col gap-1.5 bg-[var(--bg)] p-2 text-[var(--foreground)] ${className}`}
    >
      <div className="flex items-center justify-between gap-1">
        <h2 className="px-1 text-sm font-semibold">Threads</h2>
        {onNewThread && (
          <button
            type="button"
            onClick={onNewThread}
            className="btn btn-ghost btn-sm whitespace-nowrap"
          >
            New thread
          </button>
        )}
      </div>
      <ThreadSearchControls search={search} />
      <fieldset className="flex min-w-0 items-center gap-1">
        <legend className="sr-only">Filter threads</legend>
        {(
          [
            ["all", "All"],
            ["running", `Running ${counts.running}`],
            ["needs_you", `Needs you ${counts.needsYou}`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
            className="btn btn-ghost btn-sm min-w-0 shrink truncate aria-pressed:bg-accent-soft! aria-pressed:text-accent!"
          >
            {label}
          </button>
        ))}
      </fieldset>

      <div className="flex-1 space-y-2 overflow-y-auto pr-0.5">
        {pinnedThreads.length > 0 && (
          <section aria-label="Pinned threads">
            <div className="px-1.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
              Pinned
            </div>
            <div className="space-y-0.5">{pinnedThreads.map((t) => renderThreadRow(t))}</div>
          </section>
        )}

        {projectPaths.map((path) => {
          const projectName = getProjectName(path);
          const group = projectGroups.get(path) ?? [];
          return (
            <section key={path} aria-label={projectName}>
              <div className="flex items-center px-1.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-muted">
                <span className="truncate">{projectName}</span>
                <span className="ml-auto font-mono">{group.length}</span>
              </div>
              <div className="space-y-0.5">
                {buildThreadLineage(group, undefined, search.includeArchived).map(
                  ({ thread, depth }) => renderThreadRow(thread, depth),
                )}
              </div>
            </section>
          );
        })}

        {scheduledThreads.length > 0 && (
          <section aria-label="Scheduled threads">
            <div className="px-1.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
              Scheduled
            </div>
            <div className="space-y-0.5">{scheduledThreads.map((t) => renderThreadRow(t))}</div>
          </section>
        )}

        {filteredThreads.length === 0 && (
          <div className="px-2 py-4 text-center text-[12px] text-[var(--muted-foreground)]">
            {searching ? "No matching titles." : "No threads to show."}
          </div>
        )}
        <ThreadMessageResults
          search={search}
          threads={filterThreadsForSearch(
            threads.filter(
              (thread) => thread.projectPath === activeProjectPath && matchesStatus(thread),
            ),
            "",
            search.includeArchived,
          )}
          onSelect={onSelectMessage}
        />
      </div>

      {onOpenUsage && (
        <button
          type="button"
          onClick={onOpenUsage}
          className="mt-auto flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] text-[var(--foreground-secondary)] hover:bg-[var(--subtle)]"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="h-3.5 w-3.5 shrink-0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <path d="M3 13V8M7 13V4M11 13V7M15 13H1" strokeLinecap="round" />
          </svg>
          <span>Usage &amp; limits</span>
          <span
            aria-hidden="true"
            className="ml-auto flex h-[4px] w-[70px] gap-0.5 overflow-hidden rounded-[2px]"
          >
            {todayUsageByProvider?.some((item) => item.tokens > 0) ? (
              todayUsageByProvider
                .filter((item) => item.tokens > 0)
                .map((item) => (
                  <span
                    key={item.providerId}
                    className="h-full rounded-[2px]"
                    style={{
                      flexGrow: item.tokens,
                      backgroundColor: getProviderMeta(item.providerId).colorVar,
                    }}
                  />
                ))
            ) : (
              <span className="h-full w-full rounded-[2px] bg-border" />
            )}
          </span>
        </button>
      )}
    </aside>
  );
}
