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
    <div role="tabpanel" aria-label="Score" className="min-h-0 flex-1 overflow-auto px-3 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2 px-2">
        <span className="text-xs text-muted">Last 15 minutes</span>
        <select
          aria-label="Score scope"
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
      <p className="px-2 text-[11px] text-muted">● Edit · □ Read · ◆ Build · Lock for approval</p>
    </div>
  );
}
