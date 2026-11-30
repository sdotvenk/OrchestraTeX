import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { pathsEqual } from "@/lib/path";
import { projectRelativePath } from "./edit-attribution";
import { buildScoreLanes, createScoreCollector, SCORE_WINDOW_MS, type ScoreMark } from "./score";
import type { AgentStreamEvent, ThreadSummary } from "./types";
import { type TurnBuilds, turnBuildLabel } from "./use-turn-builds";

export function useScore(
  projectPath: string | null,
  threads: readonly ThreadSummary[],
  visible = true,
  turnBuilds?: TurnBuilds,
) {
  const [marks, setMarks] = useState<ScoreMark[]>([]);
  const [clock, setEnd] = useState(Date.now);
  const collector = useMemo(() => createScoreCollector(), []);
  const threadList = useRef(threads);
  threadList.current = threads;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const refresh = useCallback(() => {
    if (refreshTimer.current !== null) clearTimeout(refreshTimer.current);
    refreshTimer.current = null;
    const now = Date.now();
    setEnd(now);
    setMarks(collector.snapshot(now));
  }, [collector]);

  const queueRefresh = useCallback(() => {
    if (!visibleRef.current || refreshTimer.current !== null) return;
    refreshTimer.current = setTimeout(refresh, 250);
  }, [refresh]);

  useEffect(() => {
    if (visible) {
      refresh();
    }
  }, [visible, refresh]);

  useEffect(() => {
    if (!projectPath) return;
    if (visibleRef.current) refresh();
    let active = true;
    const eventThreads = new Map<string, ThreadSummary>();
    const unlisten = listen<AgentStreamEvent>("agent-event", ({ payload }) => {
      if (!active) return;
      if (payload.type === "threadUpdated") {
        if (pathsEqual(payload.thread.projectPath, projectPath)) {
          eventThreads.set(payload.thread.id, payload.thread);
        }
        return;
      }
      if (
        payload.type !== "partUpdated" &&
        payload.type !== "messageAdded" &&
        payload.type !== "interactionRequested" &&
        payload.type !== "interactionResolved"
      ) {
        return;
      }
      const thread =
        eventThreads.get(payload.threadId) ??
        threadList.current.find((item) => item.id === payload.threadId);
      if (!thread || !pathsEqual(thread.projectPath, projectPath)) return;
      if (collector.ingest(projectPath, payload, Date.now(), thread.workspacePath ?? projectPath)) {
        queueRefresh();
      }
    });
    const clock = setInterval(() => {
      if (visibleRef.current) refresh();
      else collector.prune(Date.now());
    }, 15_000);
    return () => {
      active = false;
      clearInterval(clock);
      if (refreshTimer.current !== null) clearTimeout(refreshTimer.current);
      refreshTimer.current = null;
      void unlisten.then((dispose) => dispose());
    };
  }, [collector, projectPath, queueRefresh, refresh]);

  const recordUser = useCallback(
    (kind: "edit" | "compile", path?: string) => {
      if (!projectPath) return;
      const filePath = path ? projectRelativePath(projectPath, path) : null;
      const at = Date.now();
      collector.recordUser({
        id: JSON.stringify([projectPath, "you", kind, filePath, at]),
        projectPath,
        kind,
        at,
        filePath: filePath ?? undefined,
      });
      queueRefresh();
    },
    [collector, projectPath, queueRefresh],
  );

  const approveWait = useCallback(
    (threadId: string, interactionId: string) => {
      if (!projectPath) return;
      collector.approve(projectPath, threadId, interactionId);
      queueRefresh();
    },
    [collector, projectPath, queueRefresh],
  );

  const end = Math.max(clock, ...Object.values(turnBuilds ?? {}).map((build) => build?.at ?? 0));
  const start = end - SCORE_WINDOW_MS;
  const lanes = useMemo(() => {
    if (!projectPath) return [];
    const builds = Object.values(turnBuilds ?? {}).flatMap((build): ScoreMark[] =>
      build && (build.result || build.error)
        ? [
            {
              id: JSON.stringify([build.projectPath, build.threadId, build.messageId, "build"]),
              projectPath: build.projectPath,
              threadId: build.threadId,
              messageId: build.messageId,
              kind: "compile",
              at: build.at,
              toolTitle: turnBuildLabel(build),
              turnBuild: true,
            },
          ]
        : [],
    );
    return buildScoreLanes(projectPath, threads, [...marks, ...builds], start, end);
  }, [end, marks, projectPath, start, threads, turnBuilds]);
  return { lanes, start, end, recordUser, approveWait };
}
