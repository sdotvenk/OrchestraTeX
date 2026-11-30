"use client";

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { approvedFirstTurnPrompt, projectInstructionsPrompt } from "@/lib/memory";
import { type DelegateDraft, type DelegateResult, validateDelegateTask } from "./delegate-task";
import { readThreadQueues, type ThreadQueues } from "./queue-storage";
import type {
  AgentProviderId,
  AgentSettings,
  AgentStreamEvent,
  AgentThread,
  AttachmentInput,
  InteractionMode,
  InteractionResponse,
  MessageDisplay,
  ProviderStatus,
  QueuedTarget,
  QueueMessageOptions,
  RateLimitsSnapshot,
  RuntimeMode,
  SlashCommandInfo,
  ThreadSummary,
} from "./types";
import {
  type AgentState,
  applyAgentStreamEvent,
  applyPartDeltas,
  type BufferedDelta,
  createInitialAgentState,
  enqueueThreadMessage,
  removeQueuedThreadMessage,
  updateQueuedThreadMessage,
  upsertThreadSummary,
} from "./use-agent-reducer";

export const BUILTIN_SLASH_COMMANDS: SlashCommandInfo[] = [
  { name: "new", description: "Start a new conversation thread" },
  { name: "clear", description: "Start a fresh thread in this project" },
  { name: "compact", description: "Compact thread context to reduce tokens" },
  {
    name: "plan",
    description: "Switch to Plan mode (architect before editing)",
    argumentHint: "[prompt]",
  },
  {
    name: "default",
    description: "Switch to Default coding/writing mode",
    argumentHint: "[prompt]",
  },
  { name: "fork", description: "Fork current thread into a new copy" },
  { name: "usage", description: "Open session token usage & rate limits" },
];

export interface UseAgentOptions {
  projectPath: string | null;
  settings: AgentSettings;
  onOpenUsage?: () => void;
}

export interface CreateThreadOptions {
  providerId?: AgentProviderId;
  model?: string;
  reasoningEffort?: string;
  interactionMode?: InteractionMode;
  runtimeMode?: RuntimeMode;
  title?: string;
  separateCopy?: boolean;
}

export interface UpdateThreadPatch {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  providerId?: AgentProviderId;
  model?: string;
  reasoningEffort?: string;
  interactionMode?: InteractionMode;
  runtimeMode?: RuntimeMode;
  allowAgentDelegation?: boolean;
}

export function normalizeAgentThread(thread: AgentThread): AgentThread {
  const rawMessages = Array.isArray(thread.messages) ? thread.messages : [];
  return {
    ...thread,
    messages: rawMessages.map((msg) => ({
      ...msg,
      parts: Array.isArray(msg.parts) ? msg.parts : [],
      changedFiles: Array.isArray(msg.changedFiles) ? msg.changedFiles : [],
    })),
    pendingInteraction: thread.pendingInteraction ?? null,
    tasks: Array.isArray(thread.tasks) ? thread.tasks : [],
  };
}

export function resolvePreferredEffort(
  modelInfo:
    | {
        supportsEffort?: boolean;
        defaultEffort?: string | null;
        supportedEffortLevels?: string[];
      }
    | undefined,
  requestedEffort?: string,
  savedEffort?: string,
): string | undefined {
  if (!modelInfo?.supportsEffort) return undefined;
  const supported = modelInfo.supportedEffortLevels ?? [];
  const isSupported = (val?: string | null): val is string =>
    Boolean(val && (supported.length === 0 || supported.includes(val)));
  if (isSupported(requestedEffort)) return requestedEffort;
  if (isSupported(savedEffort)) return savedEffort;
  if (isSupported(modelInfo.defaultEffort)) return modelInfo.defaultEffort;
  return supported[0] ?? undefined;
}

export function useAgent({ projectPath, settings, onOpenUsage }: UseAgentOptions) {
  const [state, setState] = useState<AgentState>(createInitialAgentState);

  const threadLoadGeneration = useRef(0);
  const pendingLoad = useRef<{ projectPath: string; threadId: string } | null>(null);
  const [loadingThread, setLoadingThread] = useState<typeof pendingLoad.current>(null);
  const clearActiveThread = useCallback(() => {
    threadLoadGeneration.current += 1;
    pendingLoad.current = null;
    setLoadingThread(null);
    setState((prev) => ({ ...prev, activeThread: null }));
  }, []);
  const projectPathRef = useRef(projectPath);
  const settingsRef = useRef(settings);
  const stateRef = useRef(state);
  const onOpenUsageRef = useRef(onOpenUsage);

  projectPathRef.current = projectPath;
  settingsRef.current = settings;
  stateRef.current = state;
  onOpenUsageRef.current = onOpenUsage;

  const pendingDeltasRef = useRef<Map<string, BufferedDelta>>(new Map());
  const rafIdRef = useRef<number | null>(null);
  const dispatchingQueueThreads = useRef(new Set<string>());
  const [queuesProject, setQueuesProject] = useState<string | null>(null);

  const saveQueues = useCallback(
    async (project: string, update?: (queues: ThreadQueues) => ThreadQueues) => {
      const queues = await readThreadQueues(project, update);
      if (project === projectPathRef.current) {
        setState((previous) => ({ ...previous, queuesByThread: queues }));
        setQueuesProject(project);
      }
    },
    [],
  );

  const showQueueError = useCallback((error: unknown) => {
    setState((previous) => ({ ...previous, error: String(error) }));
  }, []);

  useEffect(() => {
    if (projectPath) void saveQueues(projectPath).catch(showQueueError);
  }, [projectPath, saveQueues, showQueueError]);
  const drainPendingDeltas = useCallback((): BufferedDelta[] => {
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    if (pendingDeltasRef.current.size === 0) {
      return [];
    }
    const items = Array.from(pendingDeltasRef.current.values());
    pendingDeltasRef.current.clear();
    return items;
  }, []);

  const scheduleDeltaFlush = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      if (pendingDeltasRef.current.size === 0) return;
      const batch = Array.from(pendingDeltasRef.current.values());
      pendingDeltasRef.current.clear();
      setState((prev) => applyPartDeltas(prev, batch));
    });
  }, []);

  // Subscribe once to Rust `agent-event` stream
  useEffect(() => {
    let active = true;
    const unlistenPromise = listen<AgentStreamEvent>("agent-event", (event) => {
      if (!active) return;
      const payload = event.payload;
      if (
        payload.type === "threadUpdated" &&
        payload.thread.projectPath !== projectPathRef.current
      ) {
        return;
      }
      if (payload.type === "partDelta") {
        const key = `${payload.threadId}::${payload.messageId}::${payload.partId}::${payload.partType}`;
        const existing = pendingDeltasRef.current.get(key);
        if (existing) {
          existing.delta += payload.delta;
        } else {
          pendingDeltasRef.current.set(key, {
            threadId: payload.threadId,
            messageId: payload.messageId,
            partId: payload.partId,
            partType: payload.partType,
            delta: payload.delta,
          });
        }
        scheduleDeltaFlush();
        return;
      }

      const buffered = drainPendingDeltas();
      setState((prev) => {
        const next = buffered.length > 0 ? applyPartDeltas(prev, buffered) : prev;
        if (
          payload.type === "turnStatus" &&
          next.activeThread?.summary.id !== payload.threadId &&
          !next.threads.some((thread) => thread.id === payload.threadId)
        ) {
          return next;
        }
        return applyAgentStreamEvent(next, payload);
      });
    });

    return () => {
      active = false;
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, [drainPendingDeltas, scheduleDeltaFlush]);

  useEffect(() => {
    let active = true;
    const unlisten = listen<{ projectPath: string; requestId: string }>(
      "agent-delegation-context-request",
      async ({ payload: { projectPath, requestId } }) => {
        if (!active || projectPath !== projectPathRef.current) return;
        const { text } = await approvedFirstTurnPrompt(projectPath, "");
        const context = await projectInstructionsPrompt(projectPath, text);
        if (!active || projectPath !== projectPathRef.current) return;
        await invoke("agent_delegation_context", { projectPath, requestId, context }).catch(
          () => {},
        );
      },
    );
    return () => {
      active = false;
      void unlisten.then((dispose) => dispose()).catch(() => {});
    };
  }, []);

  const providerProbe = useRef<{
    pending?: Promise<ProviderStatus[]>;
    providers?: ProviderStatus[];
    cancel?: () => void;
  }>(undefined);

  const probeProviders = useCallback((force: boolean, signal?: AbortSignal) => {
    const previous = providerProbe.current;
    if (previous) {
      if (!force && previous.pending) return previous.pending;
      if (!force && previous.providers) return Promise.resolve(previous.providers);
    }

    previous?.cancel?.();
    const requestId = crypto.randomUUID();
    const probe: NonNullable<typeof providerProbe.current> = {};
    const abort = () => {
      if (providerProbe.current !== probe) return;
      providerProbe.current = undefined;
      setState((prev) => ({ ...prev, loadingProviders: false }));
      void invoke("agent_cancel_provider_probe", { requestId }).catch(console.error);
    };
    probe.cancel = abort;
    providerProbe.current = probe;
    signal?.addEventListener("abort", abort, { once: true });
    setState((prev) => ({ ...prev, loadingProviders: true }));
    probe.pending = invoke<ProviderStatus[]>("agent_list_providers", {
      requestId,
    })
      .then((providers) => {
        if (providerProbe.current !== probe) return [];
        probe.providers = providers;
        setState((prev) => ({ ...prev, providers, loadingProviders: false }));
        return providers;
      })
      .catch((err: unknown) => {
        if (providerProbe.current === probe) {
          const error = err instanceof Error ? err.message : String(err);
          setState((prev) => ({ ...prev, loadingProviders: false, error }));
        }
        return [];
      })
      .finally(() => {
        signal?.removeEventListener("abort", abort);
        delete probe.cancel;
        delete probe.pending;
      });
    return probe.pending;
  }, []);

  const refreshProviders = useCallback(() => probeProviders(true), [probeProviders]);
  const ensureProviders = useCallback(
    (signal?: AbortSignal) => probeProviders(false, signal),
    [probeProviders],
  );

  const refreshRateLimits = useCallback(async (providerId: AgentProviderId) => {
    const snap = await invoke<RateLimitsSnapshot | null>("agent_refresh_rate_limits", {
      providerId,
    });
    if (snap) {
      setState((prev) => ({
        ...prev,
        providers: prev.providers.map((p) =>
          p.id === providerId ? { ...p, rateLimits: snap } : p,
        ),
      }));
    }
    return snap;
  }, []);

  const loadThread = useCallback(
    async (threadId: string, overrideProjectPath?: string): Promise<AgentThread | null> => {
      const targetProject = overrideProjectPath ?? projectPathRef.current;
      if (!targetProject) return null;
      const generation = ++threadLoadGeneration.current;
      const request = { projectPath: targetProject, threadId };
      pendingLoad.current = request;
      setLoadingThread(request);
      const buffered = drainPendingDeltas();
      if (buffered.length) setState((prev) => applyPartDeltas(prev, buffered));

      const isCurrent = () =>
        generation === threadLoadGeneration.current && targetProject === projectPathRef.current;
      try {
        const snapshot = await invoke<AgentThread>("agent_load_thread", {
          projectPath: targetProject,
          threadId,
        });
        if (!isCurrent()) return null;
        const loaded = normalizeAgentThread(snapshot);
        setState((prev) => ({
          ...prev,
          activeThread: loaded,
          threads: upsertThreadSummary(prev.threads, loaded.summary),
          error: null,
        }));
        return loaded;
      } catch (error) {
        if (!isCurrent()) return null;
        throw error;
      } finally {
        if (pendingLoad.current === request) {
          pendingLoad.current = null;
          setLoadingThread(null);
        }
      }
    },
    [drainPendingDeltas],
  );

  const rememberThread = useCallback((thread: ThreadSummary) => {
    if (thread.projectPath !== projectPathRef.current) return;
    setState((previous) =>
      previous.threads.some((item) => item.id === thread.id)
        ? previous
        : { ...previous, threads: upsertThreadSummary(previous.threads, thread) },
    );
  }, []);

  const refreshThreads = useCallback(
    async (overrideProjectPath?: string) => {
      const targetProject = overrideProjectPath ?? projectPathRef.current;
      if (!targetProject) {
        setState((prev) => ({ ...prev, threads: [], activeThread: null }));
        return [];
      }
      setState((prev) => ({ ...prev, loadingThreads: true }));
      const priorSelection = threadLoadGeneration.current;
      try {
        const threads = await invoke<ThreadSummary[]>("agent_list_threads", {
          projectPath: targetProject,
        });
        if (targetProject !== projectPathRef.current) return [];
        setState((prev) => ({
          ...prev,
          threads,
          loadingThreads: false,
        }));
        const currentActive = stateRef.current.activeThread;
        const activeMatchesProject = currentActive?.summary.projectPath === targetProject;
        if (
          !activeMatchesProject &&
          pendingLoad.current?.projectPath !== targetProject &&
          priorSelection === threadLoadGeneration.current
        ) {
          const first = threads.find((t) => !t.archived) ?? threads[0];
          if (first) {
            await loadThread(first.id, targetProject);
          } else {
            setState((prev) => ({ ...prev, activeThread: null }));
          }
        }
        return threads;
      } catch (err) {
        if (targetProject !== projectPathRef.current) return [];
        const message = err instanceof Error ? err.message : String(err);
        setState((prev) => ({
          ...prev,
          loadingThreads: false,
          error: message,
        }));
        return [];
      }
    },
    [loadThread],
  );

  // Reload project threads when workspace changes
  useEffect(() => {
    void refreshThreads(projectPath ?? undefined);
  }, [projectPath, refreshThreads]);

  const resolveDefaultProvider = useCallback((providers: ProviderStatus[]): AgentProviderId => {
    const preferred = settingsRef.current.defaultProvider;
    const preferredStatus = providers.find((p) => p.id === preferred);
    if (preferredStatus?.installed && preferredStatus.authenticated) {
      return preferred;
    }
    const ready = providers.find((p) => p.installed && p.authenticated);
    if (ready) return ready.id;
    const installed = providers.find((p) => p.installed);
    if (installed) return installed.id;
    return preferred;
  }, []);

  const resolveDefaultModelAndEffort = useCallback(
    (
      provider: ProviderStatus | undefined,
      providerId: AgentProviderId,
      requestedModel?: string,
      requestedEffort?: string,
    ) => {
      const savedModel = settingsRef.current.defaultModelByProvider[providerId];
      const fallbackModel =
        provider?.models.find((m) => m.isDefault)?.id ?? provider?.models[0]?.id;
      const model = requestedModel ?? savedModel ?? fallbackModel;
      const modelInfo = provider?.models.find((m) => m.id === model);
      const savedEffort = settingsRef.current.defaultEffortByProvider[providerId];
      const reasoningEffort = resolvePreferredEffort(modelInfo, requestedEffort, savedEffort);
      return { model, reasoningEffort };
    },
    [],
  );

  const createThread = useCallback(
    async (opts?: CreateThreadOptions): Promise<AgentThread | null> => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return null;
      const providers = await ensureProviders();
      if (projectPathRef.current !== targetProject) return null;
      const providerId = opts?.providerId ?? resolveDefaultProvider(providers);
      const { model, reasoningEffort } = resolveDefaultModelAndEffort(
        providers.find((provider) => provider.id === providerId),
        providerId,
        opts?.model,
        opts?.reasoningEffort,
      );
      const thread = normalizeAgentThread(
        await invoke<AgentThread>("agent_create_thread", {
          projectPath: targetProject,
          providerId,
          model,
          reasoningEffort,
          interactionMode: opts?.interactionMode ?? settingsRef.current.defaultInteractionMode,
          runtimeMode: opts?.runtimeMode ?? settingsRef.current.defaultRuntimeMode,
          title: opts?.title,
          separateCopy: opts?.separateCopy,
        }),
      );
      setState((prev) => ({
        ...prev,
        activeThread: thread,
        threads: upsertThreadSummary(prev.threads, thread.summary),
        error: null,
      }));
      return thread;
    },
    [ensureProviders, resolveDefaultModelAndEffort, resolveDefaultProvider],
  );

  const updateThread = useCallback(
    async (threadId: string, patch: UpdateThreadPatch): Promise<ThreadSummary | null> => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return null;
      try {
        const updated = await invoke<ThreadSummary>("agent_update_thread", {
          projectPath: targetProject,
          threadId,
          ...patch,
        });
        setState((prev) => ({
          ...prev,
          threads: upsertThreadSummary(prev.threads, updated),
          activeThread:
            prev.activeThread?.summary.id === updated.id
              ? { ...prev.activeThread, summary: updated }
              : prev.activeThread,
          error: null,
        }));
        return updated;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setState((prev) => ({ ...prev, error: message }));
        return null;
      }
    },
    [],
  );

  const deleteThread = useCallback(
    async (threadId: string) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return;
      await invoke("agent_delete_thread", {
        projectPath: targetProject,
        threadId,
      });
      const remaining = stateRef.current.threads.filter((t) => t.id !== threadId);
      const wasActive = stateRef.current.activeThread?.summary.id === threadId;
      await saveQueues(targetProject, ({ [threadId]: _removed, ...remaining }) => remaining).catch(
        showQueueError,
      );
      setState((prev) => {
        return {
          ...prev,
          threads: prev.threads.filter((t) => t.id !== threadId),
          activeThread: wasActive ? null : prev.activeThread,
        };
      });
      if (wasActive) {
        const nextThread = remaining.find((t) => !t.archived) ?? remaining[0];
        if (nextThread) {
          await loadThread(nextThread.id, targetProject);
        }
      }
    },
    [loadThread, saveQueues, showQueueError],
  );

  const forkThread = useCallback(async (threadId: string): Promise<AgentThread | null> => {
    const targetProject = projectPathRef.current;
    if (!targetProject) return null;
    const forked = normalizeAgentThread(
      await invoke<AgentThread>("agent_fork_thread", {
        projectPath: targetProject,
        threadId,
      }),
    );
    setState((prev) => ({
      ...prev,
      activeThread: forked,
      threads: upsertThreadSummary(prev.threads, forked.summary),
      error: null,
    }));
    return forked;
  }, []);

  const compactThread = useCallback(async (threadId: string) => {
    const targetProject = projectPathRef.current;
    if (!targetProject) return;
    await invoke("agent_compact_thread", {
      projectPath: targetProject,
      threadId,
    });
  }, []);

  const interruptTurn = useCallback(async (threadId: string) => {
    const targetProject = projectPathRef.current;
    if (!targetProject) return;
    try {
      await invoke("agent_interrupt_turn", { projectPath: targetProject, threadId });
    } catch (error) {
      if (
        projectPathRef.current === targetProject &&
        stateRef.current.activeThread?.summary.id === threadId
      ) {
        setState((previous) => ({ ...previous, error: String(error) }));
      }
      throw error;
    }
  }, []);

  const respondInteraction = useCallback(
    async (threadId: string, interactionId: string, response: InteractionResponse) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return;
      await invoke("agent_respond_interaction", {
        projectPath: targetProject,
        threadId,
        interactionId,
        response,
      });
    },
    [],
  );

  const delegateMessage = useCallback(
    async (
      parent: ThreadSummary,
      draft: DelegateDraft,
      attachments: AttachmentInput[] = [],
      display?: MessageDisplay,
      queue?: QueuedTarget,
    ) => {
      const project = projectPathRef.current;
      if (parent.projectPath !== project) throw new Error("Open a parent thread in this project.");
      const { prompt, ...target } = validateDelegateTask(
        parent,
        stateRef.current.providers,
        draft,
        attachments,
      );
      const { text } = await approvedFirstTurnPrompt(target.projectPath, prompt);
      const brief = await projectInstructionsPrompt(target.projectPath, text);
      if (projectPathRef.current !== project)
        throw new Error("The project changed before sending.");
      const child = await invoke<DelegateResult>("agent_delegate_thread", {
        ...target,
        queue,
        brief,
        attachments: attachments.length ? attachments : undefined,
        displayText: display?.displayText ?? (brief !== prompt ? prompt : undefined),
        displayLabel: display?.displayLabel,
      });
      rememberThread(child.summary);
      return child;
    },
    [rememberThread],
  );

  const queueMessage = useCallback(
    async (
      threadId: string,
      content: string,
      attachments: AttachmentInput[] = [],
      opts?: QueueMessageOptions,
    ) => {
      if (!content.trim() && attachments.length === 0) return;
      const project = projectPathRef.current;
      const { activeThread, threads } = stateRef.current;
      const thread =
        activeThread?.summary.id === threadId
          ? activeThread.summary
          : threads.find((item) => item.id === threadId);
      if (!project || thread?.projectPath !== project)
        throw new Error("Open a thread to queue a message.");
      const destination = opts?.destination && { ...opts.destination };
      const target = {
        id: crypto.randomUUID(),
        providerId: thread.providerId,
        workspace: thread.workspacePath ?? project,
        model: thread.model ?? null,
        reasoningEffort: thread.reasoningEffort ?? null,
      };
      const inputs = attachments.map((attachment) => ({ ...attachment }));
      const snapshot = inputs.some((input) => input.filePath)
        ? await invoke<AttachmentInput[]>("agent_snapshot_attachments", {
            projectPath: project,
            providerId: destination?.providerId ?? target.providerId,
            attachments: inputs,
          })
        : inputs;
      await saveQueues(
        project,
        (queuesByThread) =>
          enqueueThreadMessage(
            { ...createInitialAgentState(), queuesByThread },
            threadId,
            content,
            snapshot,
            target.id,
            { ...opts, destination, target },
          ).queuesByThread,
      );
    },
    [saveQueues],
  );

  const changeQueue = useCallback(
    (
      threadId: string,
      queueId: string,
      action: "remove" | "edit" | "up" | "retry",
      content = "",
    ) => {
      const project = projectPathRef.current;
      if (!project || dispatchingQueueThreads.current.has(threadId)) return;
      void saveQueues(project, (queuesByThread) => {
        const state = { ...createInitialAgentState(), queuesByThread };
        if (action === "remove")
          return removeQueuedThreadMessage(state, threadId, queueId).queuesByThread;
        if (action === "edit")
          return updateQueuedThreadMessage(state, threadId, queueId, content).queuesByThread;
        const items = [...(queuesByThread[threadId] ?? [])];
        const index = items.findIndex((item) => item.id === queueId);
        const item = items[index];
        if (!item) return queuesByThread;
        const previous = items[index - 1];
        if (action === "up" && previous) [items[index - 1], items[index]] = [item, previous];
        if (action === "retry") items[index] = { ...item, error: undefined };
        return { ...queuesByThread, [threadId]: items };
      }).catch(showQueueError);
    },
    [saveQueues, showQueueError],
  );

  const steerTurn = useCallback(
    async (
      threadId: string,
      content: string,
      attachments: AttachmentInput[] = [],
      opts?: { displayText?: string; displayLabel?: string },
    ) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return;
      const outgoing = await projectInstructionsPrompt(targetProject, content);
      if (targetProject !== projectPathRef.current)
        throw new Error("The project changed before the message was sent");
      await invoke("agent_steer_turn", {
        projectPath: targetProject,
        threadId,
        content: outgoing,
        attachments: attachments.length > 0 ? attachments : undefined,
        displayText: opts?.displayText ?? (outgoing !== content ? content : undefined),
        displayLabel: opts?.displayLabel,
      });
    },
    [],
  );

  const dispatchMessageToThread = useCallback(
    async (
      threadId: string,
      content: string,
      attachments: AttachmentInput[] = [],
      opts?: {
        displayText?: string;
        displayLabel?: string;
        reviewMessageId?: string;
        queue?: QueuedTarget;
      },
    ) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) return;
      const previousFailures = stateRef.current.turnErrors[threadId];
      setState((prev) => ({ ...prev, sending: true, error: null }));
      try {
        const outgoing = await projectInstructionsPrompt(targetProject, content);
        if (targetProject !== projectPathRef.current)
          throw new Error("The project changed before the message was sent");
        await invoke("agent_send_message", {
          projectPath: targetProject,
          threadId,
          content: outgoing,
          reviewMessageId: opts?.reviewMessageId,
          queue: opts?.queue,
          attachments: attachments.length > 0 ? attachments : undefined,
          displayText: opts?.displayText ?? (outgoing !== content ? content : undefined),
          displayLabel: opts?.displayLabel,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setState((prev) => {
          if (
            prev.activeThread?.summary.id !== threadId ||
            targetProject !== projectPathRef.current ||
            Object.entries(prev.turnErrors[threadId] ?? {}).some(
              ([id, error]) => error === message && previousFailures?.[id] !== message,
            )
          )
            return prev;
          return { ...prev, error: message };
        });
        throw err;
      } finally {
        setState((prev) => ({ ...prev, sending: false }));
      }
    },
    [],
  );

  const sendMessage = useCallback(
    async (
      content: string,
      attachments: AttachmentInput[] = [],
      opts?: {
        targetThreadId?: string;
        forceNewThread?: boolean;
        requireIdle?: boolean;
        reviewMessageId?: string;
        displayText?: string;
        displayLabel?: string;
      },
    ) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) {
        if (opts?.requireIdle) throw new Error("No project is open");
        return;
      }

      const trimmed = content.trim();
      if (!trimmed && attachments.length === 0) return;

      // Handle built-in client slash commands when no attachments override
      const spaceIdx = trimmed.indexOf(" ");
      const cmdToken = (spaceIdx >= 0 ? trimmed.slice(0, spaceIdx) : trimmed).toLowerCase();
      const cmdRest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : "";

      let thread: AgentThread | null = null;
      if (cmdToken === "/new" || cmdToken === "/clear") {
        const current = stateRef.current.activeThread?.summary;
        thread = await createThread(
          current
            ? {
                providerId: current.providerId,
                model: current.model ?? undefined,
                reasoningEffort: current.reasoningEffort ?? undefined,
                interactionMode: current.interactionMode,
                runtimeMode: current.runtimeMode,
              }
            : undefined,
        );
        if (!cmdRest) return;
      }

      if (cmdToken === "/usage" && !cmdRest) {
        onOpenUsageRef.current?.();
        return;
      }

      if (!thread) {
        const targetThreadId = opts?.targetThreadId;
        thread = opts?.forceNewThread
          ? null
          : targetThreadId
            ? stateRef.current.activeThread?.summary.id === targetThreadId
              ? stateRef.current.activeThread
              : await loadThread(targetThreadId)
            : stateRef.current.activeThread;
      }

      if (!thread || thread.summary.projectPath !== targetProject) {
        if (opts?.requireIdle) throw new Error("The selected thread is no longer available");
        thread = await createThread();
      }
      if (!thread) return;

      if (cmdToken === "/fork" && !cmdRest) {
        await forkThread(thread.summary.id);
        return;
      }

      if (cmdToken === "/compact" && !cmdRest) {
        await compactThread(thread.summary.id);
        return;
      }

      if (cmdToken === "/plan" || cmdToken === "/default") {
        const targetMode: InteractionMode = cmdToken === "/plan" ? "plan" : "default";
        const updated = await updateThread(thread.summary.id, { interactionMode: targetMode });
        if (!updated) {
          const err = new Error(stateRef.current.error ?? "Failed to update thread mode");
          err.name = "ThreadModeUpdateError";
          throw err;
        }
        if (!cmdRest) return;
      }

      const finalText =
        (cmdToken === "/plan" ||
          cmdToken === "/default" ||
          cmdToken === "/new" ||
          cmdToken === "/clear") &&
        cmdRest
          ? cmdRest
          : content;

      // If this thread is currently mid-turn, queue rather than failing
      if (thread.summary.status === "running" || thread.summary.status === "waiting_input") {
        if (opts?.requireIdle) throw new Error("This thread already has a turn in progress");
        await queueMessage(thread.summary.id, finalText, attachments, {
          displayText: opts?.displayText,
          displayLabel: opts?.displayLabel,
        });
        return;
      }

      const outgoing =
        thread.messages.length === 0
          ? (await approvedFirstTurnPrompt(targetProject, finalText)).text
          : finalText;
      if (targetProject !== projectPathRef.current) {
        throw new Error("The project changed before the message was sent");
      }
      await dispatchMessageToThread(thread.summary.id, outgoing, attachments, {
        ...opts,
        displayText: opts?.displayText ?? (outgoing !== finalText ? finalText : undefined),
      });
    },
    [
      compactThread,
      createThread,
      dispatchMessageToThread,
      forkThread,
      loadThread,
      queueMessage,
      updateThread,
    ],
  );

  useEffect(() => {
    if (!projectPath || queuesProject !== projectPath) return;
    for (const thread of state.threads) {
      if (
        thread.projectPath !== projectPath ||
        thread.archived ||
        !["idle", "error"].includes(thread.status)
      )
        continue;
      if (dispatchingQueueThreads.current.has(thread.id)) continue;
      const item = state.queuesByThread[thread.id]?.[0];
      if (!item?.target || item.error) continue;
      if (item.destination && state.providers.length === 0) continue;
      dispatchingQueueThreads.current.add(thread.id);
      const target = item.target;
      const display = {
        displayText: item.displayText ?? undefined,
        displayLabel: item.displayLabel ?? undefined,
      };
      void (async () => {
        let failure: string | undefined;
        try {
          if (item.destination) {
            await delegateMessage(
              thread,
              { ...item.destination, prompt: item.content, title: "" },
              item.attachments,
              display,
              target,
            );
          } else {
            await dispatchMessageToThread(thread.id, item.content, item.attachments, {
              ...display,
              queue: target,
            });
          }
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
        try {
          await saveQueues(projectPath, (queues) => ({
            ...queues,
            [thread.id]: (queues[thread.id] ?? []).flatMap((queued) =>
              queued.id !== item.id ? [queued] : failure ? [{ ...queued, error: failure }] : [],
            ),
          }));
        } finally {
          dispatchingQueueThreads.current.delete(thread.id);
        }
      })().catch(showQueueError);
    }
  }, [
    projectPath,
    queuesProject,
    state.providers.length,
    state.threads,
    state.queuesByThread,
    delegateMessage,
    dispatchMessageToThread,
    saveQueues,
    showQueueError,
  ]);

  const runOneShotPrompt = useCallback(
    async (prompt: string, opts?: { providerId?: AgentProviderId; model?: string }) => {
      const targetProject = projectPathRef.current;
      if (!targetProject) {
        throw new Error("No project open");
      }
      const thread = stateRef.current.activeThread?.summary;
      const providerId =
        opts?.providerId ?? thread?.providerId ?? resolveDefaultProvider(await ensureProviders());
      if (projectPathRef.current !== targetProject) throw new Error("Project changed");
      const model =
        opts?.model ?? thread?.model ?? settingsRef.current.defaultModelByProvider[providerId];
      return invoke<string>("agent_one_shot_prompt", {
        projectPath: targetProject,
        providerId,
        model: model ?? undefined,
        prompt,
      });
    },
    [ensureProviders, resolveDefaultProvider],
  );

  const clearError = useCallback(() => {
    setState((prev) => ({ ...prev, error: null }));
  }, []);

  const activeProviderStatus = useMemo(() => {
    const pid =
      state.activeThread?.summary.providerId ??
      (() => {
        const preferred = settings.defaultProvider;
        const preferredStatus = state.providers.find((p) => p.id === preferred);
        if (preferredStatus?.installed && preferredStatus.authenticated) {
          return preferred;
        }
        const ready = state.providers.find((p) => p.installed && p.authenticated);
        if (ready) return ready.id;
        const installed = state.providers.find((p) => p.installed);
        if (installed) return installed.id;
        return preferred;
      })();
    return state.providers.find((p) => p.id === pid) ?? null;
  }, [settings.defaultProvider, state.activeThread?.summary.providerId, state.providers]);

  const availableSlashCommands = useMemo(() => {
    const providerCommands = activeProviderStatus?.commands ?? [];
    const merged = [...BUILTIN_SLASH_COMMANDS];
    const seen = new Set(merged.map((c) => c.name.toLowerCase()));
    for (const cmd of providerCommands) {
      const normalized = cmd.name.replace(/^\//, "").toLowerCase();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        merged.push({ ...cmd, name: cmd.name.replace(/^\//, "") });
      }
    }
    return merged;
  }, [activeProviderStatus]);

  return useMemo(
    () => ({
      providers: state.providers,
      threads: state.threads,
      activeThread: state.activeThread,
      loadingThreadId:
        loadingThread?.projectPath === projectPath ? loadingThread?.threadId : undefined,
      activeProviderStatus,
      availableSlashCommands,
      queuesByThread: queuesProject === projectPath ? state.queuesByThread : {},
      providerLogs: state.providerLogs,
      loadingProviders: state.loadingProviders,
      loadingThreads: state.loadingThreads,
      sending: state.sending,
      error: state.error,
      turnErrors: state.turnErrors,
      clearError,
      ensureProviders,
      refreshProviders,
      refreshRateLimits,
      refreshThreads,
      rememberThread,
      delegateMessage,
      loadThread,
      clearActiveThread,
      createThread,
      updateThread,
      deleteThread,
      forkThread,
      compactThread,
      sendMessage,
      dispatchMessageToThread,
      steerTurn,
      interruptTurn,
      respondInteraction,
      queueMessage,
      changeQueue,
      runOneShotPrompt,
    }),
    [
      clearActiveThread,
      state.providers,
      loadingThread,
      state.threads,
      state.activeThread,
      activeProviderStatus,
      availableSlashCommands,
      state.queuesByThread,
      queuesProject,
      projectPath,
      state.providerLogs,
      state.loadingProviders,
      state.loadingThreads,
      state.sending,
      state.error,
      state.turnErrors,
      clearError,
      ensureProviders,
      refreshProviders,
      refreshRateLimits,
      refreshThreads,
      rememberThread,
      delegateMessage,
      loadThread,
      createThread,
      updateThread,
      deleteThread,
      forkThread,
      compactThread,
      sendMessage,
      dispatchMessageToThread,
      steerTurn,
      interruptTurn,
      respondInteraction,
      queueMessage,
      changeQueue,
      runOneShotPrompt,
    ],
  );
}
