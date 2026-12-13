"use client";

import type { FileNode } from "@orchestratex/shared";
import {
  ArrowLeft,
  ArrowSquareOut,
  Chats,
  GitFork,
  Plus,
  SidebarSimple,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { threadContextBlock } from "@/lib/agent/composer-mentions";
import { formatModelDisplayName, formatProviderDisplayName } from "@/lib/agent/model-display";
import { type ScoreMark, scoreTurnId } from "@/lib/agent/score";
import { getThreadFamily } from "@/lib/agent/thread-lineage";
import type { MessageSearchTarget } from "@/lib/agent/thread-search";
import {
  summarizeThreadSeed,
  type ThreadHandoff,
  threadHandoffAttachments,
} from "@/lib/agent/thread-seed";
import type {
  AgentProviderId,
  AgentSettings,
  AgentThread,
  AttachmentInput,
  InteractionMode,
  RuntimeMode,
  ThreadSummary,
} from "@/lib/agent/types";
import type { useAgent } from "@/lib/agent/use-agent";
import type { TurnBuilds } from "@/lib/agent/use-turn-builds";
import { VOICE_COLORS } from "@/lib/editor/voice-colors";
import { AgentComposer, type AgentDraftInjection } from "./agent-composer";
import { ChatScore } from "./chat-score";
import { ChatTurnDiff } from "./chat-turn-diff";
import { MessageTimeline } from "./message-timeline";
import { formatShortPath } from "./orchestration-types";
import { ProjectContext } from "./project-context";
import { ProviderOnboarding } from "./provider-onboarding";
import { TasksDisplay } from "./tasks-display";
import { ThreadDelegationSetting } from "./thread-delegation-setting";
import { ThreadFamily } from "./thread-family";
import { ThreadList } from "./thread-list";
import { UsagePopover } from "./usage-popover";
import { flattenFileNodes, formatTokenCount, toRelativeProjectPath } from "./utils";

type UseAgentReturn = ReturnType<typeof useAgent>;

const CHAT_TABS = {
  conversation: "Chat",
  diff: "Diff",
  subagents: "Subagents",
} as const;
type ChatTab = keyof typeof CHAT_TABS;

interface AgentPanelProps {
  agent: UseAgentReturn;
  agentSettings: AgentSettings;
  onUpdateAgentSettings: (patch: Partial<AgentSettings>) => void;
  onSetDefaultModel: (providerId: AgentProviderId, modelId: string) => void;
  onSetDefaultEffort: (providerId: AgentProviderId, effort: string) => void;
  projectPath: string | null;
  captureCurrentPdf?: () => Promise<AttachmentInput>;
  files: FileNode[];
  activeFile?: string | null;
  usageOpen: boolean;
  onUsageOpenChange: (open: boolean) => void;
  draftInjection?: AgentDraftInjection | null;
  onDraftConsumed?: () => void;
  onFileClick?: (path: string) => void;
  onRunTerminalCommand: (command: string) => void;
  onOpenAgentSettings: () => void;
  onOpenWorkspace?: () => void;
  onApproveInteraction?: (threadId: string, interactionId: string) => void;
  mode?: "docked" | "workspace";
  threePane?: boolean;
  chatMode?: boolean;
  messageSearchTarget?: MessageSearchTarget | null;
  lineageThreads: ThreadSummary[];
  onNewThread: (onCreated?: () => void, handoff?: ThreadHandoff) => void;
  onOpenDelegate?: (onCreated: () => void) => void;
  score?: React.ComponentProps<typeof ChatScore>["score"];
  scoreDock?: HTMLDivElement | null;
  turnBuilds?: TurnBuilds;
  onSwitchToPdf?: () => void;
  onDockInWrite?: () => void;
  latestBuildLogExcerpt?: string | null;
  spellCheck?: boolean;
  onClose?: () => void;
  chatHasGit?: boolean;
  beforeChatMutation?: (dir: string) => void;
  onChatFilesChanged?: () => void;
  onPreviewPdf?: (dir: string, threadId: string, checkpointId: string) => void;
  previewBuilding?: boolean;
  onCancelPreview?: () => void;
}

export const AgentPanel = memo(function AgentPanel({
  agent,
  agentSettings,
  onUpdateAgentSettings,
  onSetDefaultModel,
  onSetDefaultEffort,
  projectPath,
  captureCurrentPdf,
  files,
  activeFile,
  usageOpen,
  onUsageOpenChange,
  draftInjection,
  onDraftConsumed,
  onFileClick,
  onRunTerminalCommand,
  onOpenAgentSettings,
  onOpenWorkspace,
  onApproveInteraction,
  mode = "docked",
  threePane = false,
  messageSearchTarget,
  chatMode = false,
  lineageThreads,
  onNewThread,
  onOpenDelegate,
  score,
  scoreDock,
  turnBuilds,
  onSwitchToPdf,
  onDockInWrite,
  latestBuildLogExcerpt = null,
  spellCheck = true,
  onClose,
  chatHasGit,
  beforeChatMutation,
  onChatFilesChanged,
  onPreviewPdf,
  previewBuilding,
  onCancelPreview,
}: AgentPanelProps) {
  const chatToggleRef = useRef<HTMLButtonElement>(null);
  const [view, setView] = useState<"chat" | "threads" | "providers">("chat");
  const [tabSelection, setTabSelection] = useState<{
    tab: ChatTab;
    threadId: string | null;
    turnId?: string;
    markId?: string;
  } | null>(null);
  const [scoreError, setScoreError] = useState<string | null>(null);

  const projectFiles = useMemo(() => flattenFileNodes(files, projectPath), [files, projectPath]);

  const activeThread = agent.activeThread;
  const contextControl = projectPath && (
    <ProjectContext key={projectPath} projectPath={projectPath} thread={activeThread} />
  );
  const activeThreadId = activeThread?.summary.id ?? null;
  const switchingThread = Boolean(
    agent.loadingThreadId && agent.loadingThreadId !== activeThreadId,
  );
  useEffect(() => {
    if (agent.loadingThreadId) setView("chat");
  }, [agent.loadingThreadId]);
  const family =
    chatMode && activeThread ? getThreadFamily(activeThread.summary, lineageThreads) : null;
  const parentThread = family?.ancestors.at(-1);
  const childCount = family?.children.length ?? 0;
  const activeProvider = agent.activeProviderStatus;

  const selectedTab = tabSelection?.threadId === activeThreadId ? tabSelection : null;
  const chatTab = selectedTab?.tab ?? "conversation";
  const setChatTab = (tab: ChatTab) => setTabSelection({ tab, threadId: activeThreadId });
  const matchingMessage =
    messageSearchTarget &&
    messageSearchTarget.projectPath === projectPath &&
    messageSearchTarget.threadId === activeThreadId
      ? messageSearchTarget
      : null;
  useEffect(() => {
    if (!matchingMessage) return;
    setView("chat");
    setTabSelection({ tab: "conversation", threadId: matchingMessage.threadId });
  }, [matchingMessage]);
  const subagentsTab = useRef<HTMLButtonElement>(null);
  const showDelegatedChild = () => {
    setChatTab("subagents");
    requestAnimationFrame(() => subagentsTab.current?.focus());
  };
  useEffect(() => {
    if (!draftInjection) return;
    setView("chat");
    setTabSelection(null);
  }, [draftInjection]);

  const openScoreMark = async (mark: ScoreMark) => {
    setScoreError(null);
    if (!mark.threadId) {
      if (mark.filePath) onFileClick?.(mark.filePath);
      return;
    }
    try {
      const thread =
        mark.threadId === activeThreadId && !agent.loadingThreadId
          ? activeThread
          : await agent.loadThread(mark.threadId);
      if (!thread) return;
      const turnId =
        chatMode &&
        (mark.kind === "edit" || mark.turnBuild) &&
        mark.messageId &&
        beforeChatMutation &&
        onChatFilesChanged
          ? scoreTurnId(thread.messages, mark.messageId)
          : undefined;
      setView("chat");
      setTabSelection({
        tab: turnId ? "diff" : "conversation",
        threadId: thread.summary.id,
        turnId,
        markId: mark.id,
      });
    } catch {
      setScoreError("Could not open this activity’s thread.");
    }
  };
  const currentProviderId =
    activeThread?.summary.providerId ?? activeProvider?.id ?? agentSettings.defaultProvider;

  const [userBypassedOnboarding, setUserBypassedOnboarding] = useState(false);
  const anyReadyProvider = useMemo(
    () => agent.providers.some((p) => p.installed && p.authenticated),
    [agent.providers],
  );
  const needsOnboarding =
    !userBypassedOnboarding &&
    agent.providers.length > 0 &&
    !agent.loadingProviders &&
    (!activeProvider?.installed || !activeProvider.authenticated) &&
    !(activeThread?.messages?.length ?? 0);

  useEffect(() => {
    if (anyReadyProvider) {
      setUserBypassedOnboarding(false);
    }
  }, [anyReadyProvider]);

  const handleSelectProvider = async (providerId: AgentProviderId) => {
    const targetProvider = agent.providers.find((p) => p.id === providerId);
    const savedModel = agentSettings.defaultModelByProvider[providerId];
    const defaultModel =
      savedModel ??
      targetProvider?.models.find((m) => m.isDefault)?.id ??
      targetProvider?.models[0]?.id;
    const modelInfo = targetProvider?.models.find((m) => m.id === defaultModel);
    const savedEffort = agentSettings.defaultEffortByProvider[providerId];
    const supported = modelInfo?.supportedEffortLevels ?? [];
    const validSaved =
      savedEffort && (supported.length === 0 || supported.includes(savedEffort))
        ? savedEffort
        : undefined;
    const defaultEffort = modelInfo?.supportsEffort
      ? (validSaved ?? modelInfo.defaultEffort ?? supported[0] ?? undefined)
      : undefined;

    if (activeThread) {
      const updated = await agent.updateThread(activeThread.summary.id, {
        providerId,
        model: defaultModel ?? "",
        reasoningEffort: defaultEffort ?? "",
      });
      if (!updated) return;
    }
    onUpdateAgentSettings({ defaultProvider: providerId });
  };

  const handleChangeModel = async (modelId: string) => {
    const modelInfo = activeProvider?.models.find((m) => m.id === modelId);
    const savedEffort = agentSettings.defaultEffortByProvider[currentProviderId];
    const supported = modelInfo?.supportedEffortLevels ?? [];
    const validSaved =
      savedEffort && (supported.length === 0 || supported.includes(savedEffort))
        ? savedEffort
        : undefined;
    const effort = modelInfo?.supportsEffort
      ? (validSaved ?? modelInfo.defaultEffort ?? supported[0] ?? "")
      : "";
    if (activeThread) {
      const updated = await agent.updateThread(activeThread.summary.id, {
        model: modelId,
        reasoningEffort: effort,
      });
      if (!updated) return;
    }
    onSetDefaultModel(currentProviderId, modelId);
  };

  const handleChangeEffort = async (effort: string) => {
    if (activeThread) {
      const updated = await agent.updateThread(activeThread.summary.id, {
        reasoningEffort: effort,
      });
      if (!updated) return;
    }
    onSetDefaultEffort(currentProviderId, effort);
  };

  const handleChangeInteractionMode = async (mode: InteractionMode) => {
    if (activeThread) {
      const updated = await agent.updateThread(activeThread.summary.id, {
        interactionMode: mode,
      });
      if (!updated) return;
    }
    onUpdateAgentSettings({ defaultInteractionMode: mode });
  };

  const handleChangeRuntimeMode = async (mode: RuntimeMode) => {
    if (activeThread) {
      const updated = await agent.updateThread(activeThread.summary.id, {
        runtimeMode: mode,
      });
      if (!updated) return;
    }
    onUpdateAgentSettings({ defaultRuntimeMode: mode });
  };

  const { sendMessage, respondInteraction, runOneShotPrompt } = agent;
  const handleSend = useCallback(
    async (
      content: string,
      attachments?: AttachmentInput[],
      opts?: { displayText?: string; displayLabel?: string },
    ) => {
      setUserBypassedOnboarding(true);
      setView("chat");
      await sendMessage(content, attachments, opts);
    },
    [sendMessage],
  );

  const resolveThreadContext = useCallback(
    async (threadIds: string[]) => {
      if (!projectPath) return "";
      const threads = await Promise.all(
        threadIds.map((threadId) =>
          invoke<AgentThread>("agent_load_thread", { projectPath, threadId }),
        ),
      );
      return threads.map(threadContextBlock).join("\n\n");
    },
    [projectPath],
  );

  const handleSendToThread = useCallback(
    async (threadId: string, content: string, attachments: AttachmentInput[]) => {
      const target = agent.threads.find((thread) => thread.id === threadId);
      if (!target || target.archived) throw new Error("That thread is no longer available.");
      if (target.status === "running" || target.status === "waiting_input") {
        await agent.queueMessage(threadId, content, attachments);
      } else {
        await agent.dispatchMessageToThread(threadId, content, attachments);
      }
    },
    [agent],
  );

  const handleQuickPrompt = useCallback(
    (prompt: string) => {
      void handleSend(prompt);
    },
    [handleSend],
  );

  const handleRespondInteraction = useCallback(
    async (interactionId: string, response: Parameters<typeof respondInteraction>[2]) => {
      if (!activeThread) return;
      await respondInteraction(activeThread.summary.id, interactionId, response);
      if (
        (response.kind === "approvalDecision" && response.decision !== "deny") ||
        (response.kind === "planDecision" && response.approved)
      ) {
        onApproveInteraction?.(activeThread.summary.id, interactionId);
      }
    },
    [activeThread, respondInteraction, onApproveInteraction],
  );

  const handleStartFromMessage = useCallback(
    (id: string) => {
      if (!activeThread) return;
      onNewThread(undefined, {
        providerId: activeThread.summary.providerId,
        attachments: threadHandoffAttachments(activeThread.messages, id),
        summarize: () =>
          summarizeThreadSeed(activeThread.messages, id, (prompt) =>
            runOneShotPrompt(prompt, {
              providerId: activeThread.summary.providerId,
              model: activeThread.summary.model ?? undefined,
            }),
          ),
      });
    },
    [activeThread, onNewThread, runOneShotPrompt],
  );

  const queuedForActive = activeThread ? (agent.queuesByThread[activeThread.summary.id] ?? []) : [];
  const closeThreads = () => {
    setView("chat");
    chatToggleRef.current?.focus();
  };

  const recentTabs = useMemo(
    () => agent.threads.filter((t) => !t.archived).slice(0, 3),
    [agent.threads],
  );
  const activeVoice = VOICE_COLORS[currentProviderId] ?? VOICE_COLORS.claude;
  const providerDisplayName = formatProviderDisplayName(currentProviderId);
  const currentModelId =
    activeThread?.summary.model ?? activeProvider?.models?.[0]?.id ?? "default";
  const currentModelLabel =
    formatModelDisplayName(currentModelId, activeProvider?.models) || "Default";
  const currentEffort = activeThread?.summary.reasoningEffort ?? null;
  const currentRuntime = activeThread?.summary.runtimeMode ?? agentSettings.defaultRuntimeMode;
  const runtimeLabel =
    currentRuntime === "full-access"
      ? "Full access"
      : currentRuntime === "auto-accept-edits"
        ? "Auto-accept edits"
        : "Ask before commands";
  const shortProjectPath = projectPath ? formatShortPath(projectPath) : "~/workspace";
  const contextUsedTokens = activeThread?.usage?.contextUsedTokens ?? 0;
  const compactLabel =
    contextUsedTokens > 0
      ? `${formatTokenCount(contextUsedTokens).toLowerCase()} → ~${formatTokenCount(Math.round(contextUsedTokens * 0.25)).toLowerCase()}`
      : undefined;
  const hasContextPercent = Boolean(
    activeThread?.usage?.contextWindowTokens && activeThread.usage.contextWindowTokens > 0,
  );

  return (
    <div className="relative h-full w-full flex flex-col bg-panel min-h-0 min-w-0">
      {switchingThread && (
        <div
          role="status"
          className="pointer-events-none absolute inset-0 z-10 grid place-items-center bg-panel/80 text-xs text-muted"
        >
          Opening thread…
        </div>
      )}
      <div
        aria-busy={switchingThread}
        inert={switchingThread}
        className="h-full min-h-0 flex flex-col"
      >
        {mode === "docked" && !threePane ? (
          <>
            <div className="h-9 bg-[var(--tab-strip-bg)] border-b border-border flex items-center shrink-0 min-w-0">
              <div
                className="flex items-center min-w-0 flex-1 overflow-x-auto pr-2"
                style={{
                  maskImage: "linear-gradient(to right, black calc(100% - 8px), transparent)",
                  WebkitMaskImage: "linear-gradient(to right, black calc(100% - 8px), transparent)",
                }}
              >
                {onSwitchToPdf && (
                  <button
                    type="button"
                    onClick={onSwitchToPdf}
                    className="h-9 px-3 border-r border-border text-[12.5px] text-muted hover:text-foreground inline-flex items-center gap-1.5 shrink-0"
                  >
                    <span>PDF</span>
                  </button>
                )}
                {recentTabs.map((t) => {
                  const isTabActive = t.id === activeThread?.summary.id && view === "chat";
                  const tabVoice = VOICE_COLORS[t.providerId] ?? VOICE_COLORS.claude;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        void agent.loadThread(t.id);
                        setView("chat");
                      }}
                      style={
                        isTabActive ? { boxShadow: `inset 0 -2px 0 ${tabVoice.ink}` } : undefined
                      }
                      className={`h-9 px-3 border-r border-border text-[12.5px] inline-flex items-center gap-1.5 max-w-[160px] shrink-0 ${
                        isTabActive
                          ? "bg-panel text-foreground-strong font-medium"
                          : "text-muted hover:text-foreground"
                      }`}
                    >
                      <span
                        className="size-2 rounded-full shrink-0"
                        style={{ backgroundColor: tabVoice.ink }}
                        aria-hidden="true"
                      />
                      <span className="truncate">{t.title}</span>
                    </button>
                  );
                })}
              </div>
              {onOpenWorkspace && (
                <div className="px-1.5 shrink-0 border-l border-border h-full flex items-center bg-[var(--tab-strip-bg)]">
                  <button
                    type="button"
                    onClick={onOpenWorkspace}
                    className="rounded-[7px] border border-border-dark bg-panel px-2.5 py-1 text-[12px] text-foreground inline-flex items-center gap-1 hover:bg-subtle shrink-0 whitespace-nowrap"
                  >
                    <ArrowSquareOut className="size-3" aria-hidden="true" />
                    <span>Open in Agents</span>
                  </button>
                </div>
              )}
            </div>
            <div className="px-4 py-1.5 border-b border-border/70 flex items-center gap-2 text-[12px] text-muted shrink-0 min-w-0">
              <span className="font-medium min-w-0 truncate text-foreground">
                {providerDisplayName}
              </span>
              <span className="font-mono min-w-0 max-w-[40%] truncate" title={currentModelLabel}>
                {currentModelLabel}
              </span>
              {currentEffort && (
                <>
                  <span aria-hidden="true" className="shrink-0">
                    ·
                  </span>
                  <span className="font-mono min-w-0 truncate" title={currentEffort}>
                    {currentEffort}
                  </span>
                </>
              )}
              <span aria-hidden="true" className="shrink-0">
                ·
              </span>
              <span className="min-w-0 truncate" title={runtimeLabel}>
                {runtimeLabel}
              </span>
              <span className="ml-auto font-mono min-w-0 shrink-[4] truncate">
                {shortProjectPath}
              </span>
              {contextControl}
            </div>
          </>
        ) : mode === "docked" && threePane ? (
          <div className="h-9 bg-[var(--tab-strip-bg)] border-b border-border px-3.5 flex items-center gap-2 text-[12.5px] shrink-0">
            <span
              className="size-2 rounded-full shrink-0"
              style={{ backgroundColor: activeVoice.ink }}
              aria-hidden="true"
            />
            <button
              ref={chatToggleRef}
              type="button"
              aria-expanded={view === "threads"}
              onClick={() => setView((v) => (v === "threads" ? "chat" : "threads"))}
              className="font-medium text-foreground-strong truncate hover:underline text-left"
            >
              {activeThread?.summary.title ?? "New thread"}
            </button>
            <span
              className="ml-auto min-w-0 max-w-[45%] truncate text-[11.5px] text-muted"
              title={providerDisplayName}
            >
              {providerDisplayName}
            </span>
            {contextControl}
            {onOpenWorkspace && (
              <button
                type="button"
                onClick={onOpenWorkspace}
                className="size-6 rounded inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle shrink-0"
                title="Open in Agents"
                aria-label="Open in Agents"
              >
                <ArrowSquareOut className="size-3.5" aria-hidden="true" />
              </button>
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="size-6 rounded inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle shrink-0"
                title="Close thread pane"
                aria-label="Close thread pane"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        ) : (
          <div className="@container h-10 px-4 border-b border-border/70 flex items-center gap-2 bg-panel shrink-0">
            <span
              className="size-2 rounded-full shrink-0"
              style={{ backgroundColor: activeVoice.ink }}
              aria-hidden="true"
            />
            <span className="font-semibold text-[13px] text-foreground-strong truncate">
              {activeThread?.summary.title ?? "New thread"}
            </span>
            <span
              className="hidden @min-[340px]:inline min-w-0 max-w-[40%] truncate border border-border rounded px-1.5 font-mono text-[10.5px] text-muted"
              title={activeThread?.summary.workspaceBranch ?? "main"}
            >
              {activeThread?.summary.workspaceBranch ?? "main"}
            </span>

            <div className="ml-auto flex items-center gap-0.5 shrink-0">
              {contextControl}
              {onDockInWrite && (
                <button
                  type="button"
                  onClick={onDockInWrite}
                  className="size-7 rounded-lg inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle transition-colors"
                  title="Dock beside editor"
                  aria-label="Dock beside editor"
                >
                  <SidebarSimple className="size-3.5" aria-hidden="true" />
                </button>
              )}
              {activeThread && activeProvider?.supportsFork && (
                <button
                  type="button"
                  onClick={() => {
                    void agent.forkThread(activeThread.summary.id);
                    setView("chat");
                  }}
                  className="size-7 rounded-lg inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle transition-colors"
                  title="Fork thread"
                  aria-label="Fork thread"
                >
                  <GitFork className="size-3.5" aria-hidden="true" />
                </button>
              )}
              <button
                type="button"
                disabled={!projectPath}
                onClick={() => onNewThread(() => setView("chat"))}
                className="size-7 rounded-lg inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle disabled:opacity-40 transition-colors"
                title="New chat"
                aria-label="New chat"
              >
                <Plus className="size-4" aria-hidden="true" />
              </button>
              <button
                ref={chatToggleRef}
                type="button"
                aria-expanded={view === "threads"}
                onClick={() => setView((v) => (v === "threads" ? "chat" : "threads"))}
                className={`size-7 rounded-lg inline-flex items-center justify-center transition-colors ${
                  view === "threads"
                    ? "bg-accent-soft text-accent"
                    : "text-muted hover:text-foreground hover:bg-subtle"
                }`}
                title="Switch chats"
                aria-label="Switch chats"
              >
                <Chats className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        {chatMode &&
          score &&
          scoreDock &&
          createPortal(
            <>
              {scoreError && (
                <p role="status" className="px-3 pt-1 text-xs text-muted">
                  {scoreError}
                </p>
              )}
              <ChatScore
                score={score}
                activeThreadId={activeThreadId}
                onMark={(mark) => void openScoreMark(mark)}
              />
            </>,
            scoreDock,
          )}

        {chatMode && activeThread && view === "chat" && (
          <div className="@container flex min-w-0 items-center border-b border-border px-3 shrink-0">
            <div className="flex min-w-0 overflow-x-auto" role="tablist" aria-label="Thread views">
              {(Object.keys(CHAT_TABS) as ChatTab[]).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  ref={tab === "subagents" ? subagentsTab : undefined}
                  aria-selected={chatTab === tab}
                  onClick={() => setChatTab(tab)}
                  className={`h-8 shrink-0 whitespace-nowrap px-2 @[280px]:px-3 text-xs border-b-2 ${chatTab === tab ? "border-accent text-accent" : "border-transparent text-muted"}`}
                >
                  {CHAT_TABS[tab]}
                  {tab === "subagents" && childCount > 0 && ` (${childCount})`}
                </button>
              ))}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1 pl-1">
              {parentThread && (
                <button
                  type="button"
                  onClick={() => void agent.loadThread(parentThread.id).catch(() => {})}
                  aria-label="Back to parent"
                  title={`Back to ${parentThread.title}`}
                  className="btn btn-ghost btn-sm whitespace-nowrap"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  <span className="hidden @[460px]:inline">Parent</span>
                </button>
              )}
              {onOpenDelegate && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm whitespace-nowrap"
                  onClick={() => onOpenDelegate(showDelegatedChild)}
                >
                  Delegate
                </button>
              )}
            </div>
          </div>
        )}

        {/* Tasks Progress Bar */}
        {view === "chat" && activeThread && (activeThread.tasks?.length ?? 0) > 0 && (
          <TasksDisplay tasks={activeThread.tasks ?? []} />
        )}

        {/* Global / Turn Error Banner */}
        {agent.error && (
          <div className="mx-3 mt-2 px-3 py-2 rounded-xl border border-error/30 bg-error-bg flex items-center justify-between gap-2 text-[12px] text-error">
            <div className="flex items-center gap-2 min-w-0">
              <WarningCircle className="size-4 shrink-0" aria-hidden="true" />
              <details className="min-w-0">
                <summary className="cursor-pointer font-medium">
                  The agent couldn’t complete this request.
                </summary>
                <p className="mt-1 max-h-32 overflow-auto wrap-anywhere">{agent.error}</p>
              </details>
            </div>
            <button
              type="button"
              onClick={agent.clearError}
              className="size-5 rounded-md inline-flex items-center justify-center hover:bg-panel/50 shrink-0"
              aria-label="Dismiss error"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Body View */}
        {view === "threads" ? (
          <ThreadList
            threads={agent.threads}
            activeThreadId={activeThread?.summary.id}
            providers={agent.providers}
            onSelectThread={(id) => void agent.loadThread(id)}
            onRenameThread={async (id, title) => {
              await agent.updateThread(id, { title });
            }}
            onTogglePin={async (id, pinned) => {
              await agent.updateThread(id, { pinned });
            }}
            onForkThread={async (id) => {
              await agent.forkThread(id);
            }}
            onDeleteThread={agent.deleteThread}
            onClose={closeThreads}
          />
        ) : view === "providers" || needsOnboarding ? (
          <ProviderOnboarding
            providers={agent.providers}
            activeProviderId={currentProviderId}
            loading={agent.loadingProviders}
            onSelectProvider={(pid) => {
              void handleSelectProvider(pid);
            }}
            onRunTerminalCommand={onRunTerminalCommand}
            onRefreshProviders={agent.refreshProviders}
            onOpenSettings={onOpenAgentSettings}
            onDismiss={() => {
              setUserBypassedOnboarding(true);
              setView("chat");
            }}
          />
        ) : (
          <>
            {chatMode && activeThread && beforeChatMutation && onChatFilesChanged && (
              <ChatTurnDiff
                key={selectedTab?.markId ?? activeThread.summary.id}
                thread={activeThread}
                hasGit={chatHasGit}
                scoreTurnId={selectedTab?.turnId}
                turnBuilds={turnBuilds}
                open={chatTab === "diff"}
                beforeMutation={beforeChatMutation}
                onFilesChanged={onChatFilesChanged}
                onPreviewPdf={onPreviewPdf}
                previewBuilding={previewBuilding}
                onCancelPreview={onCancelPreview}
              />
            )}
            {chatMode && activeThread && chatTab === "subagents" ? (
              <div className="flex-1 min-h-0 overflow-auto p-4">
                <ThreadDelegationSetting
                  key={activeThread.summary.id}
                  thread={activeThread.summary}
                  onChange={(allowAgentDelegation) => {
                    void agent.updateThread(activeThread.summary.id, { allowAgentDelegation });
                  }}
                />
                <ThreadFamily
                  active={activeThread.summary}
                  threads={lineageThreads}
                  onOpenThread={(thread) => void agent.loadThread(thread.id).catch(() => {})}
                  onStopThread={agent.interruptTurn}
                  onSteerThread={agent.steerTurn}
                />
                {!childCount && (
                  <div className="mt-4 flex flex-wrap items-center gap-2 px-2">
                    <p className="text-xs text-muted">No child threads yet.</p>
                    {onOpenDelegate && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm whitespace-nowrap"
                        onClick={() => onOpenDelegate(showDelegatedChild)}
                      >
                        Delegate
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : !(
                chatMode &&
                activeThread &&
                chatTab === "diff" &&
                beforeChatMutation &&
                onChatFilesChanged
              ) ? (
              <>
                <MessageTimeline
                  thread={activeThread}
                  turnBuilds={turnBuilds}
                  messageSearchTarget={matchingMessage}
                  turnErrors={activeThread ? agent.turnErrors[activeThread.summary.id] : undefined}
                  projectPath={projectPath}
                  projectFiles={projectFiles}
                  activeFile={activeFile}
                  onFileClick={onFileClick}
                  onQuickPrompt={handleQuickPrompt}
                  onRespondInteraction={handleRespondInteraction}
                  onStartFromMessage={
                    chatMode && activeThread?.summary.projectPath === projectPath
                      ? handleStartFromMessage
                      : undefined
                  }
                />

                <AgentComposer
                  key={`${projectPath}:${activeThread?.summary.id ?? "new"}`}
                  compact={mode === "docked"}
                  chatMode={chatMode}
                  activeFile={activeFile ? toRelativeProjectPath(activeFile, projectPath) : null}
                  latestBuildLogExcerpt={latestBuildLogExcerpt}
                  spellCheck={spellCheck}
                  projectPath={projectPath}
                  files={files}
                  providers={agent.providers}
                  activeThread={activeThread}
                  activeProviderStatus={activeProvider}
                  slashCommands={agent.availableSlashCommands}
                  queuedMessages={queuedForActive}
                  defaultProvider={agentSettings.defaultProvider}
                  defaultModelByProvider={agentSettings.defaultModelByProvider}
                  defaultEffortByProvider={agentSettings.defaultEffortByProvider}
                  defaultInteractionMode={agentSettings.defaultInteractionMode}
                  defaultRuntimeMode={agentSettings.defaultRuntimeMode}
                  draftInjection={draftInjection}
                  onDraftConsumed={onDraftConsumed}
                  captureCurrentPdf={captureCurrentPdf}
                  onAgentInteraction={() => void agent.ensureProviders()}
                  onDelegateMessage={agent.delegateMessage}
                  onSendMessage={handleSend}
                  mentionableThreads={agent.threads}
                  resolveThreadContext={resolveThreadContext}
                  onSendToThread={handleSendToThread}
                  onQueueMessage={agent.queueMessage}
                  onChangeQueue={agent.changeQueue}
                  onSteerActiveTurn={agent.steerTurn}
                  onInterruptTurn={agent.interruptTurn}
                  onChangeProvider={handleSelectProvider}
                  onChangeModel={handleChangeModel}
                  onChangeEffort={handleChangeEffort}
                  onChangeInteractionMode={handleChangeInteractionMode}
                  onChangeRuntimeMode={handleChangeRuntimeMode}
                  onOpenWorkspace={onOpenWorkspace}
                  workspaceLabel={activeThread?.summary.workspaceBranch ?? "Local"}
                  compactLabel={compactLabel}
                  onCompactContext={
                    activeThread && activeProvider?.supportsCompact
                      ? () => agent.compactThread(activeThread.summary.id)
                      : undefined
                  }
                  usageTrigger={
                    <UsagePopover
                      open={usageOpen}
                      onOpenChange={onUsageOpenChange}
                      provider={activeProvider}
                      usage={activeThread?.usage}
                      threadStatus={activeThread?.summary.status}
                      compactRing={true}
                      showPercent={hasContextPercent}
                      onRefreshLimits={async () => {
                        if (activeProvider) {
                          await agent.refreshRateLimits(activeProvider.id);
                        } else {
                          await agent.refreshProviders();
                        }
                      }}
                      onCompact={
                        activeThread && activeProvider?.supportsCompact
                          ? () => agent.compactThread(activeThread.summary.id)
                          : undefined
                      }
                    />
                  }
                />
              </>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
});
