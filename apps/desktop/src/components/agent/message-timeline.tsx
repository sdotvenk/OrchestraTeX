"use client";

import { ArrowDown, CaretDown, CaretRight, SpinnerGap, WarningCircle } from "@phosphor-icons/react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { platform } from "@tauri-apps/plugin-os";
import Image from "next/image";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { CheckpointDiffResult, CheckpointInfo } from "@/components/editor/history-workspace";
import { changedFigurePaths } from "@/lib/agent/figure-prompt";
import { formatModelDisplayName, formatProviderDisplayName } from "@/lib/agent/model-display";
import type { MessageSearchTarget } from "@/lib/agent/thread-search";
import { hasPendingAfterCheckpoint, threadTurnCheckpoints } from "@/lib/agent/turn-checkpoints";
import {
  type AgentMessage,
  type AgentPart,
  type AgentThread,
  agentProviderName,
  type InteractionResponse,
  isAgentProviderId,
} from "@/lib/agent/types";
import { type TurnBuilds, turnBuildAnchors } from "@/lib/agent/use-turn-builds";
import { parseMemoryProposals } from "@/lib/memory";
import { ApprovalCard } from "./approval-card";
import { findArtifactPaths } from "./artifact-paths";
import { FigurePreviewChip } from "./figure-preview-chip";
import { ProviderIcon } from "./icons";
import { MarkdownText } from "./markdown-text";
import { PlanApprovalCard } from "./plan-approval-card";
import { QuestionCard } from "./question-card";
import { ToolDisplay } from "./tool-display";
import { TurnBuildChip } from "./turn-build-chip";
import { formatRelativeTime, toRelativeProjectPath } from "./utils";

type ToolPart = Extract<AgentPart, { type: "tool" }>;
const EMPTY_TOOLS: ToolPart[] = [];

const scriptedArtifacts = new Set<string>();
const scriptPreferenceListeners = new Set<() => void>();
let scriptsAvailable: Promise<boolean> | undefined;

function subscribeToScriptPreferences(listener: () => void) {
  scriptPreferenceListeners.add(listener);
  return () => {
    scriptPreferenceListeners.delete(listener);
  };
}

function HtmlArtifactCard({
  path,
  projectPath,
  threadId,
  workspacePath,
}: {
  path: string;
  projectPath: string;
  threadId: string;
  workspacePath: string;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scriptSupport, setScriptSupport] = useState<"available" | "windows" | "unavailable">();
  const artifact = JSON.stringify([workspacePath, path]);
  const runScripts = useSyncExternalStore(
    subscribeToScriptPreferences,
    () => scriptedArtifacts.has(artifact),
    () => false,
  );

  useEffect(() => {
    if (!isTauri()) return;
    if (platform() === "windows") {
      setScriptSupport("windows");
      return;
    }
    scriptsAvailable ??= invoke<boolean>("html_artifact_scripts_available").catch(() => false);
    let active = true;
    void scriptsAvailable.then((available) => {
      if (active) setScriptSupport(available ? "available" : "unavailable");
    });
    return () => {
      active = false;
    };
  }, []);

  async function openPreview() {
    setOpening(true);
    setError(null);
    try {
      await invoke("open_html_artifact", {
        path,
        projectPath,
        threadId,
        runScripts: scriptSupport === "available" && runScripts,
      });
    } catch (error) {
      setError(typeof error === "string" ? error : "Could not open the HTML preview.");
    } finally {
      setOpening(false);
    }
  }

  return (
    <div className="rounded-lg border border-border p-3 text-xs">
      <div className="font-medium">HTML artifact</div>
      <div className="mt-1 break-all font-mono text-muted">{path}</div>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="btn-secondary rounded-lg px-2 py-1"
          disabled={opening}
          onClick={openPreview}
        >
          {opening ? "Opening…" : "Open preview"}
        </button>
        {scriptSupport === "available" && (
          <label className="flex items-center gap-1.5 text-muted">
            <input
              type="checkbox"
              checked={runScripts}
              disabled={opening}
              onChange={(event) => {
                if (event.target.checked) scriptedArtifacts.add(artifact);
                else scriptedArtifacts.delete(artifact);
                for (const listener of scriptPreferenceListeners) listener();
              }}
            />
            Run scripts
          </label>
        )}
      </div>
      {scriptSupport === "windows" && (
        <p className="mt-2 text-muted">
          Static preview only on Windows. WebView2 injects app scripts.
        </p>
      )}
      {scriptSupport === "unavailable" && (
        <p className="mt-2 text-muted">Script isolation is unavailable on this system.</p>
      )}
      {error && (
        <p role="alert" className="mt-2 break-words text-error">
          {error}
        </p>
      )}
    </div>
  );
}

function TurnFailure({ error }: { error: string }) {
  return (
    <div className="rounded-lg border border-error/30 bg-error-bg p-2.5 text-xs text-error">
      <p role="status" className="flex items-center gap-2 font-medium">
        <WarningCircle className="size-4 shrink-0" aria-hidden="true" />
        Response failed. Check the details, then try sending again.
      </p>
      <details className="mt-1.5">
        <summary className="cursor-pointer">Error details</summary>
        <p className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere">{error}</p>
      </details>
    </div>
  );
}

interface MessageTimelineProps {
  turnErrors?: Readonly<Record<string, string>>;
  turnBuilds?: TurnBuilds;
  thread: AgentThread | null;
  messageSearchTarget?: MessageSearchTarget | null;
  projectPath: string | null;
  projectFiles: string[];
  activeFile?: string | null;
  onFileClick?: (path: string) => void;
  onQuickPrompt: (prompt: string) => void;
  onRespondInteraction: (interactionId: string, response: InteractionResponse) => Promise<void>;
  onStartFromMessage?: (messageId: string) => void;
}

/**
 * Live streaming thought trace:
 * - While reasoning is actively streaming, displays a calm muted live feed with elapsed timer.
 * - Once answer text arrives or the turn finishes, folds quietly into a single clickable row
 *   ("Thought for Ns ›") unless the user explicitly toggled it open.
 */
function ReasoningBlock({
  text,
  streaming,
  hasFollowingContent,
}: {
  text: string;
  streaming: boolean;
  hasFollowingContent: boolean;
}) {
  const isActivelyThinking = streaming && !hasFollowingContent;
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const startTimeRef = useRef<number | null>(null);
  const streamRef = useRef<HTMLElement>(null);
  const streamId = useId();
  const followStreamRef = useRef(true);
  const expanded = userExpanded ?? isActivelyThinking;

  useEffect(() => {
    if (isActivelyThinking) {
      if (startTimeRef.current === null) {
        startTimeRef.current = Date.now();
      }
      const id = window.setInterval(() => {
        if (startTimeRef.current !== null) {
          setElapsedSec(Math.max(1, Math.round((Date.now() - startTimeRef.current) / 1000)));
        }
      }, 500);
      return () => window.clearInterval(id);
    }
    if (startTimeRef.current !== null) {
      setElapsedSec(Math.max(1, Math.round((Date.now() - startTimeRef.current) / 1000)));
      startTimeRef.current = null;
    }
    return undefined;
  }, [isActivelyThinking]);

  // Keep live thought trace scrolled to the newest line while thinking
  useEffect(() => {
    const stream = streamRef.current;
    if (text && isActivelyThinking && expanded && followStreamRef.current && stream) {
      stream.scrollTop = stream.scrollHeight;
    }
  }, [expanded, isActivelyThinking, text]);

  const label = isActivelyThinking
    ? elapsedSec > 0
      ? `Thinking · ${elapsedSec}s`
      : "Thinking…"
    : elapsedSec > 0
      ? `Thought for ${elapsedSec}s`
      : "Thought process";

  return (
    <div className={expanded ? "my-1 rounded-lg border border-border bg-subtle/40" : "my-0.5"}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={streamId}
        onClick={() => {
          if (!expanded) followStreamRef.current = true;
          setUserExpanded(!expanded);
        }}
        className={
          expanded
            ? "flex min-h-7 w-full items-center gap-2 rounded-lg px-2 text-left text-[12px] text-muted hover:bg-subtle hover:text-foreground transition-colors"
            : "text-[12px] italic text-muted hover:text-foreground inline-flex items-center gap-1.5 py-0.5 transition-colors"
        }
      >
        {expanded ? (
          <CaretDown className="size-3 shrink-0" aria-hidden="true" />
        ) : (
          <CaretRight className="size-3 shrink-0" aria-hidden="true" />
        )}
        <span className={expanded ? "font-medium tabular-nums" : "tabular-nums"}>{label}</span>
        {isActivelyThinking && (
          <SpinnerGap
            className="ml-auto size-3.5 shrink-0 motion-safe:animate-spin"
            aria-hidden="true"
          />
        )}
      </button>

      <div id={streamId} hidden={!expanded}>
        <section
          ref={streamRef}
          aria-label="Thought trace"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: WebKit needs a focusable target for keyboard scrolling.
          tabIndex={0}
          onScroll={(event) => {
            const stream = event.currentTarget;
            followStreamRef.current =
              stream.scrollHeight - stream.scrollTop - stream.clientHeight <= 8;
          }}
          className={`border-t border-border px-3 py-2 text-[12px] leading-relaxed text-muted whitespace-pre-wrap wrap-anywhere overflow-y-auto overscroll-contain ${
            isActivelyThinking ? "max-h-36" : "max-h-60"
          }`}
        >
          {text}
        </section>
      </div>
    </div>
  );
}

const NO_FIGURES: readonly string[] = [];

const AssistantMessageItem = memo(function AssistantMessageItem({
  message,
  turnError,
  isLast,
  isStreaming,
  projectPath,
  projectFiles,
  onFileClick,
  figurePaths,
  figureRoot,
  threadId,
}: {
  message: AgentMessage;
  turnError?: string;
  figurePaths: readonly string[];
  figureRoot: string | null;
  threadId: string | undefined;
  isLast: boolean;
  isStreaming: boolean;
  projectPath: string | null;
  projectFiles: string[];
  onFileClick?: (path: string) => void;
}) {
  // Build parent -> child tool call hierarchy
  const { childToolsByParent, knownCallIds } = useMemo(() => {
    const tools = message.parts.filter((p): p is ToolPart => p.type === "tool");
    const callIdSet = new Set(tools.map((t) => t.callId));
    const childMap = new Map<string, ToolPart[]>();
    for (const t of tools) {
      if (t.parentToolCallId && callIdSet.has(t.parentToolCallId)) {
        const list = childMap.get(t.parentToolCallId) ?? [];
        list.push(t);
        childMap.set(t.parentToolCallId, list);
      }
    }
    return { childToolsByParent: childMap, knownCallIds: callIdSet };
  }, [message.parts]);

  const hasAnyVisibleParts = message.parts.some(
    (p) =>
      p.type === "tool" ||
      p.type === "image" ||
      ((p.type === "text" || p.type === "reasoning") && p.text.trim().length > 0),
  );

  const artifacts = findArtifactPaths(message.parts, figureRoot);

  const voice = isAgentProviderId(message.providerId) ? message.providerId : undefined;
  const voiceInk = voice ? `var(--voice-${voice}-ink)` : "var(--line)";
  const voiceText = voice ? `var(--voice-${voice}-text)` : "var(--muted)";
  const providerDisplayName =
    voice === "claude" ? "Claude" : voice ? agentProviderName(voice) : "Assistant";

  const lastVisibleTextIdx = (() => {
    for (let i = message.parts.length - 1; i >= 0; i -= 1) {
      const p = message.parts[i];
      if (p?.type === "text" && p.text.trim().length > 0) return i;
    }
    return -1;
  })();

  return (
    <div
      className="space-y-2 py-1 border-l-2 pl-3"
      style={{ borderColor: voiceInk, "--message-accent": voiceText } as React.CSSProperties}
    >
      <div className="text-[11.5px] font-semibold leading-none" style={{ color: voiceText }}>
        {providerDisplayName}
      </div>
      <div className="space-y-1.5">
        {message.parts.map((part, idx) => {
          if (part.type === "reasoning") {
            const hasFollowing = message.parts
              .slice(idx + 1)
              .some(
                (next) =>
                  next.type === "tool" ||
                  next.type === "image" ||
                  ((next.type === "text" || next.type === "reasoning") &&
                    next.text.trim().length > 0),
              );
            return (
              <ReasoningBlock
                key={part.id}
                text={part.text}
                streaming={isLast && isStreaming}
                hasFollowingContent={hasFollowing}
              />
            );
          }
          if (part.type === "tool") {
            if (idx > 0 && message.parts[idx - 1]?.type === "tool") return null;
            const group: ToolPart[] = [];
            for (const next of message.parts.slice(idx)) {
              if (next.type !== "tool") break;
              if (!next.parentToolCallId || !knownCallIds.has(next.parentToolCallId))
                group.push(next);
            }
            if (group.length === 0) return null;
            return (
              <div key={part.id} className="space-y-0.5 py-0.5">
                {group.map((tool) => (
                  <ToolDisplay
                    key={tool.id}
                    part={tool}
                    childrenTools={childToolsByParent.get(tool.callId) ?? EMPTY_TOOLS}
                    projectPath={projectPath}
                    onFileClick={onFileClick}
                  />
                ))}
              </div>
            );
          }
          if (part.type === "text") {
            if (!part.text.trim()) return null;
            const showStreamingCursor = isLast && isStreaming && idx === lastVisibleTextIdx;
            return (
              <div key={part.id}>
                {parseMemoryProposals(part.text).map((segment) =>
                  segment.type === "text" ? (
                    <MarkdownText
                      key={`${part.id}-${segment.offset}`}
                      text={segment.text}
                      projectFiles={projectFiles}
                      onFileClick={onFileClick}
                    />
                  ) : null,
                )}
                {showStreamingCursor && (
                  <span
                    className="inline-block w-[7px] h-[14px] rounded-[1px] ml-1 align-[-2px] animate-pulse"
                    style={{ backgroundColor: voiceInk }}
                    aria-hidden="true"
                  />
                )}
              </div>
            );
          }
          if (part.type === "image") {
            return (
              <div
                key={part.id}
                className="rounded-xl border border-border bg-subtle p-1 inline-block overflow-hidden"
              >
                <Image
                  unoptimized
                  src={part.url}
                  alt={part.filename ?? "Attachment"}
                  width={320}
                  height={240}
                  className="max-h-48 w-auto h-auto rounded-lg object-contain"
                />
              </div>
            );
          }
          return null;
        })}

        {isLast && isStreaming && !hasAnyVisibleParts && (
          <output className="flex items-center gap-2 py-1 text-[12.5px] text-muted">
            <SpinnerGap className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            Working…
          </output>
        )}
      </div>

      {projectPath &&
        threadId &&
        artifacts.map((path) => (
          <HtmlArtifactCard
            key={path}
            path={path}
            projectPath={projectPath}
            threadId={threadId}
            workspacePath={figureRoot ?? projectPath}
          />
        ))}

      {figureRoot && figurePaths.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {figurePaths.map((path) => (
            <FigurePreviewChip
              key={path}
              path={path}
              figureRoot={figureRoot}
              showThumbnail
              worktree={figureRoot !== projectPath}
              onFileClick={onFileClick}
            />
          ))}
        </div>
      )}

      {(turnError || message.error) && <TurnFailure error={turnError ?? message.error ?? ""} />}

      {!isStreaming && hasAnyVisibleParts && (
        <div className="flex items-center gap-1.5 pt-0.5 text-[11px] text-muted-foreground">
          {message.providerId && (
            <ProviderIcon providerId={message.providerId} className="size-3 opacity-80" />
          )}
          <span>
            {formatModelDisplayName(message.model) || formatProviderDisplayName(message.providerId)}
          </span>
          <span>·</span>
          <span>{formatRelativeTime(message.createdAt)}</span>
        </div>
      )}
    </div>
  );
});

export const MessageTimeline = memo(function MessageTimeline({
  turnErrors,
  turnBuilds,
  thread,
  messageSearchTarget,
  projectPath,
  projectFiles,
  activeFile,
  onFileClick,
  onQuickPrompt,
  onRespondInteraction,
  onStartFromMessage,
}: MessageTimelineProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const matchingMessageRef = useRef<HTMLDivElement>(null);
  const matchingMessageId = messageSearchTarget?.messageId;
  const highlightClass = "rounded-lg bg-accent-soft ring-1 ring-accent/40";
  const pinnedToBottomRef = useRef(true);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distanceFromBottom < 64;
    pinnedToBottomRef.current = pinned;
    setShowJumpToLatest(!pinned && el.scrollHeight > el.clientHeight + 120);
  }, []);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedToBottomRef.current = true;
    setShowJumpToLatest(false);
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? "smooth" : "auto",
    });
  }, []);

  const messages = thread?.messages ?? [];
  const threadId = thread?.summary.id;
  const [earlierHistory, setEarlierHistory] = useState<{
    threadId: string | undefined;
    start: number;
  }>();
  const recentStart = Math.max(0, messages.length - 12);
  const matchIndex = matchingMessageId
    ? messages.findIndex((message) => message.id === matchingMessageId)
    : -1;
  const visibleStart = Math.min(
    recentStart,
    earlierHistory && earlierHistory.threadId === threadId ? earlierHistory.start : recentStart,
    matchIndex < 0 ? recentStart : Math.max(0, matchIndex - 6),
  );
  const [turnFigures, setTurnFigures] = useState<Record<string, string[]>>({});
  const workspaceDir = thread?.summary.workspacePath ?? thread?.summary.projectPath;
  const status = thread?.summary.status;
  const revision = thread?.summary.updatedAt;
  const figureThreadRef = useRef(thread);
  figureThreadRef.current = thread;
  const figureThreadId = thread?.summary.id;
  // Completed turns never change, so diff each turn once per workspace.
  const figureCacheRef = useRef(new Map<string, string[]>());
  useEffect(() => {
    void revision;
    const currentThread = figureThreadRef.current;
    if (!currentThread || !workspaceDir || !figureThreadId || !status) {
      setTurnFigures({});
      return;
    }
    if (status === "running" || status === "waiting_input") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;
    const load = async () => {
      try {
        const checkpoints = await invoke<CheckpointInfo[]>("checkpoint_list", {
          dir: workspaceDir,
        });
        if (cancelled) return;
        const firstVisibleTurn = currentThread.messages.findLastIndex(
          (message, index) => index <= visibleStart && message.role === "user",
        );
        const turns = threadTurnCheckpoints(
          checkpoints,
          figureThreadId,
          currentThread.messages.slice(Math.max(firstVisibleTurn, 0)),
        );
        const cache = figureCacheRef.current;
        const entries = await Promise.all(
          turns.map(async (turn) => {
            const cacheKey = `${workspaceDir}\0${turn.before.id}\0${turn.after.id}`;
            const cached = cache.get(cacheKey);
            if (cached) return [turn.message.id, cached] as const;
            const diff = await invoke<CheckpointDiffResult>("checkpoint_diff", {
              dir: workspaceDir,
              fromId: turn.before.id,
              toId: turn.after.id,
            });
            const paths = changedFigurePaths(diff.files);
            cache.set(cacheKey, paths);
            return [turn.message.id, paths] as const;
          }),
        );
        if (cancelled) return;
        setTurnFigures(Object.fromEntries(entries));
        if (
          retries < 3 &&
          hasPendingAfterCheckpoint(checkpoints, figureThreadId, currentThread.messages, status)
        ) {
          retries += 1;
          timer = setTimeout(() => void load(), 350);
        }
      } catch {
        // TODO: Track per-turn additions for projects without Git checkpoints.
        if (!cancelled) setTurnFigures({});
      }
    };
    // Let the transcript paint before requesting checkpoint metadata and diffs.
    timer = setTimeout(() => void load(), 160);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [figureThreadId, workspaceDir, status, revision, visibleStart]);
  const precedingUserIds = useMemo(() => {
    let lastUserId: string | undefined;
    return messages.map((message) => {
      const id = lastUserId;
      if (message.role === "user") lastUserId = message.id;
      return id;
    });
  }, [messages]);
  const buildAnchors = useMemo(() => turnBuildAnchors(messages), [messages]);
  const lastMsg = messages[messages.length - 1];
  const lastContentSig = lastMsg
    ? `${lastMsg.id}:${lastMsg.parts.length}:${lastMsg.parts
        .map((p) => (p.type === "text" || p.type === "reasoning" ? p.text.length : p.id))
        .join(",")}`
    : "";

  const pendingInteraction = thread?.pendingInteraction ?? null;
  const failureCount = turnErrors ? Object.keys(turnErrors).length : 0;
  const scrollTrigger = `${messages.length}:${lastContentSig}:${pendingInteraction?.id ?? ""}:${failureCount}`;

  useEffect(() => {
    void threadId;
    const match = messageSearchTarget && matchingMessageRef.current;
    pinnedToBottomRef.current = !match;
    if (!match) return;
    const frame = requestAnimationFrame(() => {
      match.focus({ preventScroll: true });
      match.scrollIntoView({ block: "center" });
      handleScroll();
    });
    return () => cancelAnimationFrame(frame);
  }, [threadId, messageSearchTarget, handleScroll]);

  useEffect(() => {
    void threadId;
    void messageSearchTarget;
    void scrollTrigger;
    if (!pinnedToBottomRef.current) return;
    const frame = requestAnimationFrame(() => scrollToBottom(false));
    return () => cancelAnimationFrame(frame);
  }, [threadId, messageSearchTarget, scrollTrigger, scrollToBottom]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    observer.observe(el);
    if (el.firstElementChild) {
      observer.observe(el.firstElementChild);
    }
    return () => observer.disconnect();
  }, []);

  const activeRelFile = activeFile ? toRelativeProjectPath(activeFile, projectPath) : null;

  const quickPrompts = [
    {
      label: activeRelFile ? `Proofread ${activeRelFile}` : "Review paper structure",
      prompt: activeRelFile
        ? `Proofread and tighten the writing in @${activeRelFile} while keeping technical precision.`
        : "Review the paper structure and suggest improvements.",
    },
    {
      label: "Fix LaTeX build errors",
      prompt: "Fix any LaTeX compilation errors or warnings in this project.",
    },
    {
      label: activeRelFile
        ? `Check equations in ${activeRelFile}`
        : "Organize citations & sections",
      prompt: activeRelFile
        ? `Verify equations, notation consistency, and citations in @${activeRelFile}.`
        : "Help organize sections, figures, and bibliography.",
    },
  ];

  const isRunning = thread?.summary.status === "running";

  return (
    <div className="flex-1 min-h-0 relative flex flex-col">
      <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[720px] px-3 py-3 space-y-4">
          {visibleStart > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                pinnedToBottomRef.current = false;
                setEarlierHistory({ threadId, start: Math.max(0, visibleStart - 24) });
              }}
            >
              Show earlier messages
            </button>
          )}
          {messages.length === 0 ? (
            <div className="py-4 space-y-4">
              <div className="flex flex-wrap items-start gap-1.5">
                {quickPrompts.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => onQuickPrompt(item.prompt)}
                    className="rounded-lg border border-border px-2.5 py-1.5 text-left text-[12px] font-medium text-foreground transition-colors hover:bg-subtle hover:border-border-dark"
                  >
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.slice(visibleStart).map((msg, visibleIndex) => {
              const idx = visibleStart + visibleIndex;
              const isMatch = msg.id === matchingMessageId;
              const matchProps = isMatch
                ? { ref: matchingMessageRef, tabIndex: -1, "data-message-search-match": true }
                : {};
              if (msg.role === "user") {
                const images = msg.parts.filter(
                  (p): p is Extract<AgentPart, { type: "image" }> => p.type === "image",
                );
                const documents = msg.parts.filter((part) => part.type === "document");
                const textParts = msg.parts.filter(
                  (p): p is Extract<AgentPart, { type: "text" }> => p.type === "text",
                );

                const displayText = msg.displayText?.trim();

                return (
                  <div
                    key={msg.id}
                    {...matchProps}
                    className={`space-y-1.5 ${isMatch ? highlightClass : ""}`}
                  >
                    <div className="flex items-center gap-2">
                      <div className="text-[11.5px] font-semibold text-foreground-strong">You</div>
                      {msg.displayLabel && (
                        <span className="rounded-md border border-border bg-subtle px-1.5 py-0.5 text-[10.5px] font-medium text-muted">
                          {msg.displayLabel}
                        </span>
                      )}
                    </div>
                    <div className="space-y-2 text-[13.5px] leading-[1.6] text-foreground">
                      {images.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {images.map((img) => (
                            <Image
                              unoptimized
                              key={img.id}
                              src={img.url}
                              alt={img.filename ?? "Attachment"}
                              width={160}
                              height={80}
                              className="h-20 w-auto rounded-lg border border-border object-contain bg-panel"
                            />
                          ))}
                        </div>
                      )}

                      {documents.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {documents.map((document) => (
                            <span
                              key={document.id}
                              title={document.filename}
                              className="inline-flex h-7 max-w-full items-center rounded-lg border border-border bg-subtle px-2 font-mono text-xs"
                            >
                              <span className="truncate">{document.filename}</span>
                            </span>
                          ))}
                        </div>
                      )}

                      {displayText ? (
                        <div className="text-[13px] whitespace-pre-wrap break-words leading-relaxed">
                          {displayText}
                        </div>
                      ) : (
                        textParts.map((tp) => (
                          <div
                            key={tp.id}
                            className="text-[13px] whitespace-pre-wrap break-words leading-relaxed"
                          >
                            {tp.text}
                          </div>
                        ))
                      )}
                    </div>
                    {(turnErrors?.[msg.id] || msg.error) && (
                      <TurnFailure error={turnErrors?.[msg.id] ?? msg.error ?? ""} />
                    )}
                    {onStartFromMessage && (
                      <button
                        type="button"
                        className="text-xs text-muted hover:text-foreground"
                        onClick={() => onStartFromMessage(msg.id)}
                      >
                        Start a new thread from here
                      </button>
                    )}
                  </div>
                );
              }

              if (msg.role === "tool") {
                return (
                  <div
                    key={msg.id}
                    {...matchProps}
                    className={`rounded-lg border border-border px-2.5 py-1 ${isMatch ? highlightClass : ""}`}
                  >
                    {msg.parts.map((part) =>
                      part.type === "tool" ? <ToolDisplay key={part.id} part={part} /> : null,
                    )}
                  </div>
                );
              }

              const isLastMsg = idx === messages.length - 1;
              const next = messages[idx + 1];
              const userMessageId = precedingUserIds[idx];
              const buildPromptId = buildAnchors.get(msg.id);
              const build = buildPromptId ? turnBuilds?.[buildPromptId] : undefined;
              const figurePaths =
                (!next || next.role === "user") && userMessageId
                  ? (turnFigures[userMessageId] ?? NO_FIGURES)
                  : NO_FIGURES;
              return (
                <div key={msg.id} {...matchProps} className={isMatch ? highlightClass : undefined}>
                  <AssistantMessageItem
                    message={msg}
                    turnError={turnErrors?.[msg.id]}
                    figurePaths={figurePaths}
                    figureRoot={workspaceDir ?? projectPath}
                    threadId={thread?.summary.id}
                    isLast={isLastMsg}
                    isStreaming={isLastMsg && Boolean(isRunning)}
                    projectPath={projectPath}
                    projectFiles={projectFiles}
                    onFileClick={onFileClick}
                  />
                  {build && build.threadId === thread?.summary.id && (
                    <TurnBuildChip build={build} />
                  )}
                  {onStartFromMessage && (
                    <button
                      type="button"
                      className="text-xs text-muted hover:text-foreground"
                      onClick={() => onStartFromMessage(msg.id)}
                    >
                      Start a new thread from here
                    </button>
                  )}
                </div>
              );
            })
          )}

          {pendingInteraction && (
            <div>
              {pendingInteraction.kind === "question" && (
                <QuestionCard
                  key={pendingInteraction.id}
                  interaction={pendingInteraction}
                  onSubmit={(answers) =>
                    onRespondInteraction(pendingInteraction.id, {
                      kind: "questionAnswer",
                      answers,
                      dismissed: false,
                    })
                  }
                  onDismiss={() =>
                    onRespondInteraction(pendingInteraction.id, {
                      kind: "questionAnswer",
                      answers: {},
                      dismissed: true,
                    })
                  }
                />
              )}
              {pendingInteraction.kind === "approval" && (
                <ApprovalCard
                  key={pendingInteraction.id}
                  interaction={pendingInteraction}
                  sessionDirectory={thread?.summary.workspacePath ?? projectPath}
                  providerLabel={
                    thread?.summary.providerId === "claude"
                      ? "Claude"
                      : thread && isAgentProviderId(thread.summary.providerId)
                        ? agentProviderName(thread.summary.providerId)
                        : "Agent"
                  }
                  onDecide={(decision) =>
                    onRespondInteraction(pendingInteraction.id, {
                      kind: "approvalDecision",
                      decision: decision.decision,
                      optionId: decision.optionId,
                      reason: decision.reason,
                    })
                  }
                />
              )}
              {pendingInteraction.kind === "planApproval" && (
                <PlanApprovalCard
                  key={pendingInteraction.id}
                  interaction={pendingInteraction}
                  onDecide={(approved, feedback) =>
                    onRespondInteraction(pendingInteraction.id, {
                      kind: "planDecision",
                      approved,
                      feedback,
                    })
                  }
                />
              )}
            </div>
          )}
        </div>
      </div>

      {showJumpToLatest && (
        <button
          type="button"
          onClick={() => scrollToBottom(true)}
          className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 px-3 py-1.5 rounded-full border border-border bg-panel text-foreground text-[12px] font-medium inline-flex items-center gap-1.5 hover:bg-subtle transition-colors"
          style={{ boxShadow: "var(--shadow-2)" }}
        >
          <ArrowDown className="size-3.5" aria-hidden="true" />
          <span>Latest</span>
        </button>
      )}
    </div>
  );
});
