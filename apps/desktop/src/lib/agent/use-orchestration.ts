import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BranchPullRequest,
  OrchestrationThreadSummary,
} from "@/components/agent/orchestration-types";
import type { AgentStreamEvent } from "./types";

export function useOrchestration(projectPath: string | null) {
  const [threads, setThreads] = useState<OrchestrationThreadSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pullRequests, setPullRequests] = useState<Record<string, BranchPullRequest | null>>({});
  const refreshGeneration = useRef(0);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;

  const refreshThreads = useCallback(async () => {
    const generation = ++refreshGeneration.current;
    setThreads((previous) => previous.filter((thread) => thread.projectPath === projectPath));
    setError(null);
    if (!projectPath) return;
    try {
      const listed = await invoke<OrchestrationThreadSummary[]>("agent_list_threads", {
        projectPath,
      });
      if (generation === refreshGeneration.current) {
        setThreads(listed);
        setError(null);
      }
    } catch (cause) {
      if (generation === refreshGeneration.current) setError(String(cause));
    }
  }, [projectPath]);

  useEffect(() => {
    let active = true;
    void refreshThreads();
    const unlisten = listen<AgentStreamEvent>("agent-event", ({ payload }) => {
      if (!active) return;
      if (payload.type === "threadUpdated") {
        const thread = payload.thread;
        if (thread.projectPath !== projectPath) return;
        setThreads((previous) => [thread, ...previous.filter((item) => item.id !== thread.id)]);
      } else if (payload.type === "threadDeleted") {
        setThreads((previous) =>
          previous.filter(
            (thread) =>
              !(thread.id === payload.threadId && thread.projectPath === payload.projectPath),
          ),
        );
      } else if (payload.type === "turnStatus") {
        setThreads((previous) =>
          previous.map((thread) =>
            thread.id === payload.threadId ? { ...thread, status: payload.status } : thread,
          ),
        );
      }
    });
    return () => {
      active = false;
      refreshGeneration.current += 1;
      void unlisten.then((dispose) => dispose());
    };
  }, [projectPath, refreshThreads]);

  useEffect(() => {
    let running = false;
    let active = true;
    const runDue = async () => {
      if (running || !projectPath) return;
      const now = Date.now();
      const hasDue = threadsRef.current.some(
        (thread) =>
          thread.projectPath === projectPath &&
          typeof thread.schedule?.runAt === "number" &&
          thread.schedule.runAt <= now &&
          !thread.archived,
      );
      if (!hasDue) return;
      running = true;
      try {
        await invoke("agent_run_due_schedules", { projectPath });
      } catch (cause) {
        if (active) setError(String(cause));
      } finally {
        if (active) void refreshThreads();
        running = false;
      }
    };
    const timer = setInterval(() => void runDue(), 5_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [projectPath, refreshThreads]);

  const refreshPullRequest = useCallback(
    async (
      thread: Pick<
        OrchestrationThreadSummary,
        "id" | "projectPath" | "workspacePath" | "workspaceBranch"
      >,
    ) => {
      const value = await invoke<BranchPullRequest | null>("git_branch_pull_request", {
        dir: thread.workspacePath ?? thread.projectPath,
        branch: thread.workspaceBranch ?? undefined,
      });
      setPullRequests((previous) => ({ ...previous, [thread.id]: value }));
    },
    [],
  );

  return { threads, refreshThreads, pullRequests, refreshPullRequest, error };
}
