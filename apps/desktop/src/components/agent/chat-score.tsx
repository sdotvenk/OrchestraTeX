import { useMemo, useState } from "react";
import { ScoreDrawer } from "@/components/editor/score-drawer";
import { type ScoreLane, type ScoreMark, scopeScoreLanes } from "@/lib/agent/score";
import type { ThreadSummary } from "@/lib/agent/types";

export function ChatScore({
  score,
  activeThreadId,
  onMark,
}: {
  score: { lanes: ScoreLane[]; threads: readonly ThreadSummary[]; start: number; end: number };
  activeThreadId: string | null;
  onMark: (mark: ScoreMark) => void;
}) {
  const [scope, setScope] = useState<"project" | "thread">("project");
  const { lanes, threads, start, end } = score;
  const selectedScope = activeThreadId ? scope : "project";
  const scopedLanes = useMemo(() => {
    const scoped = scopeScoreLanes(
      lanes,
      threads,
      selectedScope === "thread" ? activeThreadId : null,
    );
    const active = threads.find((thread) => thread.id === activeThreadId && !thread.archived);
    if (active && !scoped.some((lane) => lane.id === active.id)) {
      const activeLane = {
        id: active.id,
        title: active.title,
        provider: active.providerId,
        nested: Boolean(active.parentThreadId),
        marks: [],
      };
      return [activeLane, ...scoped];
    }
    return scoped;
  }, [activeThreadId, lanes, selectedScope, threads]);

  return (
    <div className="px-3 pb-2">
      <div className="flex items-center justify-between gap-2 px-2">
        <span className="truncate text-xs text-muted">
          Last 15 minutes
          {scopedLanes.some((lane) => lane.marks.length) ? "" : " · No recent activity"}
        </span>
        <fieldset
          aria-label="Filter agent activity"
          className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-lg bg-sunken p-0.5"
        >
          {(
            [
              ["project", "All threads"],
              ["thread", "This thread"],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              aria-pressed={selectedScope === value}
              disabled={value === "thread" && !activeThreadId}
              title={value === "thread" ? "This thread and its subagents" : "All project threads"}
              className="h-6 whitespace-nowrap rounded-md px-2 text-xs font-medium text-muted hover:text-foreground aria-pressed:bg-panel aria-pressed:text-foreground-strong aria-pressed:shadow-xs disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-accent"
              onClick={() => setScope(value)}
            >
              {label}
            </button>
          ))}
        </fieldset>
      </div>
      <ScoreDrawer chat lanes={scopedLanes} start={start} end={end} onMark={onMark} />
    </div>
  );
}
