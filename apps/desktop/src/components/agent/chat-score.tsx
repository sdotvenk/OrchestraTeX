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
  const [scope, setScope] = useState("project");
  const { lanes, threads, start, end } = score;
  const scopedLanes = useMemo(
    () => scopeScoreLanes(lanes, threads, scope === "thread" ? activeThreadId : null),
    [activeThreadId, lanes, scope, threads],
  );

  return (
    <div className="px-3 pb-2">
      <div className="flex flex-wrap items-center justify-between gap-2 px-2">
        <span className="text-xs text-muted">Last 15 minutes</span>
        <select
          aria-label="Filter agent activity"
          className="btn-secondary min-w-0 max-w-full rounded-lg px-2 py-1 text-xs"
          value={activeThreadId ? scope : "project"}
          onChange={(event) => setScope(event.target.value)}
        >
          <option value="project">All project threads</option>
          <option value="thread" disabled={!activeThreadId}>
            This thread and subagents
          </option>
        </select>
      </div>
      <ScoreDrawer chat lanes={scopedLanes} start={start} end={end} onMark={onMark} />
    </div>
  );
}
