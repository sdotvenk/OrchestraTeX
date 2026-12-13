"use client";

import type { FileNode } from "@orchestratex/shared";
import {
  ArrowBendUpRight,
  ArrowUp,
  CaretDown,
  ChatsCircle,
  FilePdf,
  FileText,
  Microphone,
  Plus,
  SlidersHorizontal,
  Stop,
  X,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import Image from "next/image";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  activeMention,
  type MentionItem,
  mentionToken,
  referencedThreadIds,
  replaceMention,
  resolveMentionTarget,
  suggestMentions,
} from "@/lib/agent/composer-mentions";
import type { DelegateDraft, DelegateResult } from "@/lib/agent/delegate-task";
import { buildFigurePrompt, type FigureKind } from "@/lib/agent/figure-prompt";
import { formatModelDisplayName } from "@/lib/agent/model-display";
import type {
  AgentProviderId,
  AgentThread,
  AttachmentInput,
  DelegateDestination,
  InteractionMode,
  MessageDisplay,
  ModelInfo,
  ProviderStatus,
  QueuedMessage,
  QueueMessageOptions,
  RuntimeMode,
  SlashCommandInfo,
  ThreadSummary,
} from "@/lib/agent/types";
import { BUILTIN_SLASH_COMMANDS } from "@/lib/agent/use-agent";
import {
  buildWordFillPrompt,
  FILL_FROM_WORD,
  WORD_MIME,
  type WordImport,
  wordSourceNote,
} from "@/lib/agent/word-import";
import { useSystemDictation } from "@/lib/dictation/use-system-dictation";
import { VOICE_COLORS } from "@/lib/editor/voice-colors";
import {
  attachmentAccept,
  attachmentInputSize,
  attachmentLimitError,
  attachmentMime,
  supportsAttachment,
} from "./attachment-limits";
import { CheckoutChip, CheckoutChoice } from "./checkout-choice";
import { ProviderIcon } from "./icons";
import { fileToAttachmentInput, flattenFileNodes } from "./utils";

const EMPTY_THREADS: readonly ThreadSummary[] = [];

interface LocalAttachment {
  id: string;
  input: AttachmentInput;
  word?: WordImport;
  sourceBytes?: number;
}

export interface AgentDraftInjection {
  id: number;
  text: string;
  attachments?: AttachmentInput[];
  threadId?: string;
  projectPath?: string;
  contextChip?: {
    label: string;
    snippet: string;
  };
}

interface AgentComposerProps {
  projectPath: string | null;
  /** Other threads in this project that can be @-mentioned as context or sent a follow-up. */
  mentionableThreads?: readonly ThreadSummary[];
  /** Load mentioned threads and render them as prompt context. */
  resolveThreadContext?: (threadIds: string[]) => Promise<string>;
  /** Send a prompt to another thread without switching to it. */
  onSendToThread?: (
    threadId: string,
    content: string,
    attachments: AttachmentInput[],
  ) => Promise<void>;
  captureCurrentPdf?: () => Promise<AttachmentInput>;
  files: FileNode[];
  activeFile?: string | null;
  chatMode?: boolean;
  providers: ProviderStatus[];
  activeThread: AgentThread | null;
  activeProviderStatus: ProviderStatus | null;
  slashCommands: SlashCommandInfo[];
  queuedMessages: QueuedMessage[];
  defaultProvider: AgentProviderId;
  defaultModelByProvider: Partial<Record<AgentProviderId, string>>;
  defaultEffortByProvider: Partial<Record<AgentProviderId, string>>;
  defaultInteractionMode: InteractionMode;
  defaultRuntimeMode: RuntimeMode;
  draftInjection?: AgentDraftInjection | null;
  onDraftConsumed?: () => void;
  onAgentInteraction: () => void;
  onSendMessage: (
    content: string,
    attachments?: AttachmentInput[],
    opts?: { displayText?: string; displayLabel?: string },
  ) => Promise<void>;
  onDelegateMessage: (
    parent: ThreadSummary,
    draft: DelegateDraft,
    attachments: AttachmentInput[],
    display?: MessageDisplay,
  ) => Promise<DelegateResult>;
  onQueueMessage: (
    threadId: string,
    content: string,
    attachments?: AttachmentInput[],
    opts?: QueueMessageOptions,
  ) => Promise<void>;
  onChangeQueue: (
    threadId: string,
    queueId: string,
    action: "remove" | "edit" | "up" | "retry",
    content?: string,
  ) => void;
  onSteerActiveTurn: (
    threadId: string,
    content: string,
    attachments?: AttachmentInput[],
    opts?: { displayText?: string; displayLabel?: string },
  ) => Promise<void>;
  onInterruptTurn: (threadId: string) => Promise<void>;
  onChangeProvider: (providerId: AgentProviderId) => Promise<void> | void;
  onChangeModel: (modelId: string) => Promise<void> | void;
  onChangeEffort: (effort: string) => Promise<void> | void;
  onChangeInteractionMode: (mode: InteractionMode) => Promise<void> | void;
  onChangeRuntimeMode: (mode: RuntimeMode) => Promise<void> | void;
  selectedLineRange?: { label: string; snippet?: string } | null;
  onRemoveSelectedLineRange?: () => void;
  workspaceLabel?: string;
  onOpenWorkspace?: () => void;
  compactLabel?: string;
  onCompactContext?: () => Promise<void> | void;
  usageTrigger?: React.ReactNode;
  compact?: boolean;
  latestBuildLogExcerpt?: string | null;
  spellCheck?: boolean;
}

const RUNTIME_OPTIONS: readonly {
  id: RuntimeMode;
  label: string;
  note: string;
  isAuto: boolean;
}[] = [
  {
    id: "approval-required",
    label: "Approval required",
    note: "Ask before editing files or running commands",
    isAuto: false,
  },
  {
    id: "auto-accept-edits",
    label: "Auto-accept edits",
    note: "Apply file edits automatically; ask for shell",
    isAuto: true,
  },
  {
    id: "full-access",
    label: "Full access",
    note: "Run edits and build commands without prompts",
    isAuto: true,
  },
] as const;

export function AgentComposer({
  projectPath,
  captureCurrentPdf,
  files,
  activeFile,
  chatMode = false,
  providers,
  activeThread,
  activeProviderStatus,
  slashCommands,
  queuedMessages,
  defaultProvider,
  defaultModelByProvider,
  defaultEffortByProvider,
  defaultInteractionMode,
  defaultRuntimeMode,
  draftInjection,
  onDraftConsumed,
  onAgentInteraction,
  onSendMessage,
  onQueueMessage,
  onDelegateMessage,
  onChangeQueue,
  onSteerActiveTurn,
  onInterruptTurn,
  onChangeProvider,
  onChangeModel,
  onChangeEffort,
  onChangeInteractionMode,
  onChangeRuntimeMode,
  selectedLineRange,
  onRemoveSelectedLineRange,
  workspaceLabel,
  onOpenWorkspace,
  compactLabel,
  onCompactContext,
  usageTrigger,
  compact = false,
  latestBuildLogExcerpt = null,
  spellCheck = true,
  mentionableThreads = EMPTY_THREADS,
  resolveThreadContext,
  onSendToThread,
}: AgentComposerProps) {
  const [text, setText] = useState("");
  const [cursor, setCursor] = useState(0);
  const [mentionChoice, setMentionChoice] = useState<Extract<
    MentionItem,
    { kind: "agent" | "thread" }
  > | null>(null);
  const [threadRefs, setThreadRefs] = useState<Record<string, string>>({});
  const [routeThread, setRouteThread] = useState<ThreadSummary | null>(null);
  const [destination, setDestination] = useState<DelegateDestination | null>(null);
  const [delegateError, setDelegateError] = useState<string | null>(null);
  const [sendingDelegation, setSendingDelegation] = useState(false);
  const delegatingRef = useRef(false);
  const [figureKind, setFigureKind] = useState<FigureKind | null>(null);
  const [attachments, setAttachments] = useState<LocalAttachment[]>([]);
  const [contextChip, setContextChip] = useState<{ label: string; snippet?: string } | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LocalAttachment | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [wordPreviewId, setWordPreviewId] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [readingAttachments, setReadingAttachments] = useState(false);
  const readingAttachmentsRef = useRef(false);
  const [activePopoverIdx, setActivePopoverIdx] = useState(0);
  const [dismissedPopoverKey, setDismissedPopoverKey] = useState<string | null>(null);
  const [settingsMenu, setSettingsMenu] = useState<"model" | "options" | null>(null);
  const [accessMenuOpen, setAccessMenuOpen] = useState(false);
  const [includeBuildLog, setIncludeBuildLog] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const focusComposer = useCallback(() => textareaRef.current?.focus(), []);
  const dictation = useSystemDictation(focusComposer);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const modelButtonRef = useRef<HTMLButtonElement>(null);
  const optionsButtonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const closeSettings = useCallback(() => {
    setSettingsMenu(null);
    (settingsMenu === "model" ? modelButtonRef : optionsButtonRef).current?.focus();
  }, [settingsMenu]);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, []);

  // Close settings popover on outside click or Escape
  useEffect(() => {
    if (!settingsMenu) return;
    menuRef.current?.querySelector("button")?.focus();
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        !menuRef.current?.contains(target) &&
        !modelButtonRef.current?.contains(target) &&
        !optionsButtonRef.current?.contains(target)
      ) {
        setSettingsMenu(null);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeSettings();
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [closeSettings, settingsMenu]);

  // Inject external selection as a connected context chip (or plain draft)
  useEffect(() => {
    if (
      !draftInjection ||
      (draftInjection.threadId && draftInjection.threadId !== activeThread?.summary.id) ||
      (draftInjection.projectPath && draftInjection.projectPath !== projectPath)
    )
      return;
    if (draftInjection.attachments?.length) {
      const carried = draftInjection.attachments.map((input) => ({
        id: crypto.randomUUID(),
        input,
      }));
      setAttachments((previous) => [...previous, ...carried]);
    }
    if (draftInjection.contextChip) {
      setContextChip(draftInjection.contextChip);
    } else if (draftInjection.text.trim()) {
      setText((prev) =>
        prev.trim() ? `${prev.trimEnd()}\n\n${draftInjection.text}` : draftInjection.text,
      );
    }
    setActivePopoverIdx(0);
    onDraftConsumed?.();
    requestAnimationFrame(() => {
      adjustTextareaHeight();
      textareaRef.current?.focus();
    });
  }, [
    activeThread?.summary.id,
    adjustTextareaHeight,
    draftInjection,
    onDraftConsumed,
    projectPath,
  ]);

  const currentProviderId =
    activeThread?.summary.providerId ?? activeProviderStatus?.id ?? defaultProvider;
  const providerObj = providers.find((p) => p.id === currentProviderId) ?? activeProviderStatus;

  const models: ModelInfo[] = providerObj?.models ?? [];
  const currentModel =
    activeThread?.summary.model ??
    defaultModelByProvider[currentProviderId] ??
    models.find((m) => m.isDefault)?.id ??
    models[0]?.id ??
    "";
  const selectedModelInfo = models.find((m) => m.id === currentModel);
  const supportedEfforts = selectedModelInfo?.supportedEffortLevels ?? [];
  const currentEffort =
    activeThread?.summary.reasoningEffort ??
    defaultEffortByProvider[currentProviderId] ??
    selectedModelInfo?.defaultEffort ??
    supportedEfforts[0] ??
    "";

  const interactionMode = activeThread?.summary.interactionMode ?? defaultInteractionMode;
  const runtimeMode = activeThread?.summary.runtimeMode ?? defaultRuntimeMode;
  const isRunning = activeThread?.summary.status === "running";

  const projectFilePaths = useMemo(
    () => flattenFileNodes(files, projectPath),
    [files, projectPath],
  );

  const destinationProvider = providers.find((provider) => provider.id === destination?.providerId);
  const destinationModel = destinationProvider?.models.find(
    (model) => model.id === destination?.model,
  );
  const supportedDestinationEfforts = destinationModel?.supportedEffortLevels ?? [];
  const destinationLabel = destination
    ? `${destinationProvider?.name ?? destination.providerId} · ${formatModelDisplayName(destination.model, destinationProvider?.models ?? [])}`
    : "";
  const mention = activeMention(text, cursor);
  const mentionKey = mention ? `mention:${mention.start}:${mention.query}` : null;
  const chosenTarget =
    mentionChoice?.kind === "agent" && activeThread && !activeThread.summary.archived
      ? resolveMentionTarget(mentionChoice, {
          models: defaultModelByProvider,
          efforts: defaultEffortByProvider,
        })
      : null;
  const mentionActions =
    mentionChoice?.kind === "thread"
      ? onSendToThread
        ? ["Attach as context", "Send to this thread"]
        : ["Attach as context"]
      : chosenTarget
        ? ["Mention in prompt", "Delegate to…"]
        : ["Mention in prompt"];
  const otherThreads = useMemo(
    () =>
      mentionableThreads.filter(
        (thread) => thread.id !== activeThread?.summary.id && thread.projectPath === projectPath,
      ),
    [mentionableThreads, activeThread?.summary.id, projectPath],
  );
  const matchingMentions = useMemo(
    () =>
      mentionKey && mentionKey !== dismissedPopoverKey
        ? suggestMentions(mention?.query ?? "", projectFilePaths, providers, otherThreads)
        : [],
    [dismissedPopoverKey, mentionKey, mention?.query, projectFilePaths, providers, otherThreads],
  );

  const trimmedStart = text.trimStart();
  const slashKey = `slash:${trimmedStart}`;
  const slashItems =
    !destination &&
    trimmedStart.startsWith("/") &&
    !/\s/.test(trimmedStart) &&
    dismissedPopoverKey !== slashKey
      ? (slashCommands.length ? slashCommands : BUILTIN_SLASH_COMMANDS)
          .filter((command) =>
            `${command.name} ${command.description}`
              .toLowerCase()
              .includes(trimmedStart.slice(1).toLowerCase()),
          )
          .slice(0, 10)
      : [];
  const popoverState = slashItems.length
    ? { kind: "slash" as const, key: slashKey, items: slashItems }
    : mentionKey && matchingMentions.length
      ? mentionChoice
        ? { kind: "actions" as const, key: mentionKey, items: mentionActions }
        : { kind: "mention" as const, key: mentionKey, items: matchingMentions }
      : null;
  const activeOption = Math.min(activePopoverIdx, (popoverState?.items.length ?? 1) - 1);
  const mentionOptionId = `${menuId}-mention-${activeOption}`;
  const scrollToSelectedOption = useCallback((button: HTMLButtonElement | null) => {
    button?.scrollIntoView({ block: "nearest" });
  }, []);
  const popoverKind = popoverState?.kind;

  const applySlashCommand = useCallback(
    (cmd: SlashCommandInfo) => {
      const immediateBuiltins = new Set(["new", "clear", "compact", "fork", "usage"]);
      if (immediateBuiltins.has(cmd.name.toLowerCase()) && !cmd.argumentHint) {
        setText("");
        setActivePopoverIdx(0);
        void onSendMessage(`/${cmd.name}`);
      } else {
        setText(`/${cmd.name} `);
        setActivePopoverIdx(0);
        requestAnimationFrame(() => {
          adjustTextareaHeight();
          textareaRef.current?.focus();
        });
      }
    },
    [adjustTextareaHeight, onSendMessage],
  );

  const insertMention = (token: string) => {
    if (!mention) return;
    const next = replaceMention(text, mention, token);
    setText(next.text);
    setCursor(next.cursor);
    const inserted = activeMention(next.text, next.cursor);
    if (inserted) setDismissedPopoverKey(`mention:${inserted.start}:${inserted.query}`);
    setMentionChoice(null);
    setActivePopoverIdx(0);
    requestAnimationFrame(() => {
      adjustTextareaHeight();
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  };

  const selectMention = (item: MentionItem) => {
    if (item.kind === "file") {
      insertMention(mentionToken(item));
      return;
    }
    setMentionChoice(item);
    setActivePopoverIdx(0);
  };

  const selectMentionAction = (index: number) => {
    if (!mentionChoice) return;
    if (mentionChoice.kind === "thread") {
      const token = mentionToken(mentionChoice);
      if (index === 1 && onSendToThread) {
        setRouteThread(mentionChoice.thread);
        setDestination(null);
        setDelegateError(null);
        insertMention("");
      } else if (index === 0) {
        setThreadRefs((refs) => ({ ...refs, [token]: mentionChoice.thread.id }));
        insertMention(token);
      }
      return;
    }
    if (index === 1 && !chosenTarget) return;
    if (index === 1 && chosenTarget) {
      setRouteThread(null);
      setDestination(chosenTarget);
      setDelegateError(null);
      insertMention("");
    } else if (index === 0) {
      insertMention(mentionToken(mentionChoice));
    }
  };

  const readAttachments = useCallback(
    async (read: () => Promise<Omit<LocalAttachment, "id">[]>) => {
      if (!projectPath || readingAttachmentsRef.current) return;
      readingAttachmentsRef.current = true;
      setReadingAttachments(true);
      setAttachmentError(null);
      try {
        const inputs = await read();
        const added = inputs.map((item) => ({ ...item, id: crypto.randomUUID() }));
        setAttachments((previous) => [...previous, ...added]);
      } catch (error) {
        setAttachmentError(String(error));
      } finally {
        readingAttachmentsRef.current = false;
        setReadingAttachments(false);
      }
    },
    [projectPath],
  );

  const attachmentBytes = attachments.reduce(
    (sum, { input, sourceBytes }) => sum + (sourceBytes ?? attachmentInputSize(input)),
    0,
  );
  const checkAttachmentLimits = useCallback(
    (files: readonly { size: number; mime?: string }[]) => {
      const error = attachmentLimitError(attachments.length, files, attachmentBytes);
      if (error) throw new Error(error);
    },
    [attachmentBytes, attachments.length],
  );

  const handleAddFiles = useCallback(
    async (fileList: FileList | File[], fromPicker = false) => {
      const files = Array.from(fileList).map((file) => ({
        file,
        mime: attachmentMime(file),
        size: file.size,
      }));
      await readAttachments(async () => {
        if (
          files.some(({ mime }) => !fromPicker && mime !== WORD_MIME && !mime.startsWith("image/"))
        ) {
          throw new Error("Use Attach files to choose documents.");
        }
        if (files.some(({ mime }) => !supportsAttachment(currentProviderId, mime))) {
          throw new Error(
            files.some(({ mime }) => mime === "application/pdf")
              ? "PDF attachments require Claude Code."
              : "Choose a Word, Markdown, TeX, plain text, PNG, JPEG, GIF, or WebP file.",
          );
        }
        checkAttachmentLimits(files);
        const added: Omit<LocalAttachment, "id">[] = [];
        for (const { file, mime, size } of files) {
          const input = await fileToAttachmentInput(file, mime);
          if (mime !== WORD_MIME) {
            added.push({ input });
            continue;
          }
          const word = await invoke<WordImport>("agent_import_word", {
            projectPath,
            dataUrl: input.dataUrl,
          });
          const note = new File([wordSourceNote(word)], file.name, { type: "text/plain" });
          added.push({
            input: await fileToAttachmentInput(note, note.type),
            word,
            sourceBytes: size,
          });
        }
        return added;
      });
    },
    [checkAttachmentLimits, currentProviderId, projectPath, readAttachments],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      const clipboard = e.clipboardData;
      const items = Array.from(clipboard.items);
      const files = (
        clipboard.files.length
          ? Array.from(clipboard.files)
          : items.flatMap((item) => {
              const file = item.getAsFile();
              return file ? [file] : [];
            })
      ).filter((file) => {
        const mime = attachmentMime(file);
        return mime.startsWith("image/") || mime === WORD_MIME;
      });
      if (files.length > 0) {
        e.preventDefault();
        void handleAddFiles(files);
      }
    },
    [handleAddFiles],
  );

  const hasWord = attachments.some(({ word }) => Boolean(word));
  const wordPreview = attachments.find(({ id }) => id === wordPreviewId)?.word;
  const handleSubmit = useCallback(
    async (mode: "auto" | "steer" | "queue" = "auto", fillFromWord = false) => {
      if (delegatingRef.current || readingAttachmentsRef.current) return;
      const attachmentProvider = destination?.providerId ?? currentProviderId;
      if (fillFromWord && (destination || isRunning || !hasWord)) return;
      if (hasWord && !destination && interactionMode === "plan") return;
      if (
        attachments.some(
          ({ input, word }) =>
            !supportsAttachment(attachmentProvider, word ? WORD_MIME : input.mime),
        )
      ) {
        setAttachmentError(
          attachments.some(({ input }) => input.mime === "application/pdf")
            ? "PDF attachments require Claude Code. Remove the PDF or switch providers."
            : "Word attachments require Claude Code or Codex.",
        );
        return;
      }
      const limit = attachmentLimitError(
        0,
        attachments.map(({ input, sourceBytes, word }) => ({
          mime: word ? WORD_MIME : input.mime,
          size: sourceBytes ?? attachmentInputSize(input),
        })),
      );
      if (limit) {
        setAttachmentError(limit);
        return;
      }
      const trimmed = text.trim();
      const activeChip = selectedLineRange ?? contextChip;
      const hasBuildLog = Boolean(includeBuildLog && latestBuildLogExcerpt?.trim());
      if (figureKind && !trimmed) return;
      if (!trimmed && attachments.length === 0 && !activeChip && !hasBuildLog) return;

      const chipPrefix = activeChip
        ? activeChip.snippet?.trim()
          ? `Regarding \`${activeChip.label}\`:\n\`\`\`latex\n${activeChip.snippet.trim()}\n\`\`\`\n\n`
          : `Regarding \`${activeChip.label}\`: `
        : "";
      const buildLogPrefix =
        hasBuildLog && latestBuildLogExcerpt
          ? `Build log:\n\`\`\`\n${latestBuildLogExcerpt.trim()}\n\`\`\`\n\n`
          : "";
      const request = fillFromWord
        ? buildWordFillPrompt(text)
        : figureKind
          ? buildFigurePrompt({
              description: text,
              kind: figureKind,
              activeFile,
              // The chip prefix already carries the snippet; avoid sending it twice.
              selection: activeChip ? { label: activeChip.label } : null,
            })
          : text;
      const mentionedThreads = referencedThreadIds(text, threadRefs);
      let threadContext = "";
      if (mentionedThreads.length && resolveThreadContext) {
        try {
          const context = (await resolveThreadContext(mentionedThreads)).trim();
          if (context) threadContext = `Context from other threads:\n\n${context}\n\n`;
        } catch (error) {
          setDelegateError(`Could not read a mentioned thread: ${String(error)}`);
          return;
        }
      }
      const composedContent = `${threadContext}${chipPrefix}${buildLogPrefix}${request}`.trim();
      const displayOpts = fillFromWord
        ? { displayText: FILL_FROM_WORD }
        : figureKind
          ? {
              displayText: trimmed,
              displayLabel: "Figure request",
            }
          : undefined;
      const currentAtts = attachments.map((a) => a.input);

      const savedFigureKind = figureKind;
      const savedText = text;
      const savedAttachments = attachments;
      const savedContextChip = activeChip;
      const savedIncludeBuildLog = includeBuildLog;
      const savedRoute = routeThread;

      setText("");
      setCursor(0);
      setMentionChoice(null);
      setDestination(null);
      setDelegateError(null);
      setFigureKind(null);
      setAttachments([]);
      setContextChip(null);
      setIncludeBuildLog(false);
      setThreadRefs({});
      setRouteThread(null);
      onRemoveSelectedLineRange?.();
      setDismissedPopoverKey(null);
      setActivePopoverIdx(0);
      setSettingsMenu(null);
      requestAnimationFrame(() => adjustTextareaHeight());

      try {
        if (savedRoute && onSendToThread) {
          await onSendToThread(savedRoute.id, composedContent, currentAtts);
          return;
        }
        if (destination) {
          if (!activeThread) throw new Error("Open an active thread to delegate.");
          if (isRunning) {
            await onQueueMessage(activeThread.summary.id, composedContent, currentAtts, {
              ...displayOpts,
              destination,
            });
          } else {
            delegatingRef.current = true;
            setSendingDelegation(true);
            const child = await onDelegateMessage(
              activeThread.summary,
              { ...destination, prompt: composedContent, title: "" },
              currentAtts,
              displayOpts,
            );
            if (child.dispatchError) setDelegateError(child.dispatchError);
          }
          return;
        }
        if (mode === "steer" && activeThread && providerObj?.supportsSteer) {
          await onSteerActiveTurn(
            activeThread.summary.id,
            composedContent,
            currentAtts,
            displayOpts,
          );
          return;
        }

        if (mode === "queue" && activeThread) {
          await onQueueMessage(activeThread.summary.id, composedContent, currentAtts, displayOpts);
          return;
        }

        await onSendMessage(composedContent, currentAtts, displayOpts);
      } catch (err) {
        const queueing = mode === "queue" || (mode === "auto" && isRunning);
        if (savedRoute) {
          setDelegateError(err instanceof Error ? err.message : String(err));
          setRouteThread((current) => current ?? savedRoute);
          setText((curr) => curr || savedText);
          setAttachments((curr) => (curr.length > 0 ? curr : savedAttachments));
          return;
        }
        if (destination || queueing) {
          setDelegateError(err instanceof Error ? err.message : String(err));
          setDestination((current) => current ?? destination);
        }
        if (
          destination ||
          queueing ||
          (err instanceof Error && err.name === "ThreadModeUpdateError")
        ) {
          setText((curr) => curr || savedText);
          setFigureKind((curr) => curr ?? savedFigureKind);
          setAttachments((curr) => (curr.length > 0 ? curr : savedAttachments));
          setContextChip((curr) => curr ?? savedContextChip);
          setIncludeBuildLog((curr) => curr || savedIncludeBuildLog);
          requestAnimationFrame(() => adjustTextareaHeight());
        }
      } finally {
        if (delegatingRef.current) {
          delegatingRef.current = false;
          setSendingDelegation(false);
        }
      }
    },
    [
      activeThread,
      activeFile,
      figureKind,
      adjustTextareaHeight,
      attachments,
      contextChip,
      currentProviderId,
      destination,
      hasWord,
      interactionMode,
      isRunning,
      onDelegateMessage,
      onQueueMessage,
      onRemoveSelectedLineRange,
      onSendMessage,
      onSteerActiveTurn,
      providerObj?.supportsSteer,
      selectedLineRange,
      text,
      latestBuildLogExcerpt?.trim,
      latestBuildLogExcerpt,
      includeBuildLog,
      threadRefs,
      resolveThreadContext,
      routeThread,
      onSendToThread,
    ],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (projectPath && dictation.matchesShortcut(e)) {
      e.preventDefault();
      if (!e.repeat) void dictation.toggle();
      return;
    }
    if (popoverState) {
      const maxIdx = popoverState.items.length - 1;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActivePopoverIdx(activeOption >= maxIdx ? 0 : activeOption + 1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setActivePopoverIdx(activeOption <= 0 ? maxIdx : activeOption - 1);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedPopoverKey(popoverState.key);
        setMentionChoice(null);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        if (popoverState.kind === "slash") {
          const item = popoverState.items[activeOption];
          if (item) applySlashCommand(item);
        } else if (popoverState.kind === "mention") {
          const item = popoverState.items[activeOption];
          if (item) selectMention(item);
        } else {
          selectMentionAction(activeOption);
        }
        return;
      }
    }

    if (
      e.key === "Backspace" &&
      (destination || routeThread) &&
      e.currentTarget.selectionStart === 0 &&
      e.currentTarget.selectionEnd === 0
    ) {
      e.preventDefault();
      setDestination(null);
      setRouteThread(null);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (isRunning && activeThread) {
        void handleSubmit(providerObj?.supportsSteer ? "steer" : "queue");
      } else {
        void handleSubmit("auto");
      }
    }
  };

  const canSend =
    Boolean(projectPath) &&
    !sendingDelegation &&
    !readingAttachments &&
    (!hasWord || Boolean(destination) || interactionMode !== "plan") &&
    (!figureKind || text.trim().length > 0) &&
    (text.trim().length > 0 ||
      attachments.length > 0 ||
      Boolean(contextChip) ||
      Boolean(selectedLineRange) ||
      Boolean(includeBuildLog && latestBuildLogExcerpt?.trim()));
  const modelLabel = formatModelDisplayName(currentModel, models) || providerObj?.name || "Default";
  const runtimeLabel =
    RUNTIME_OPTIONS.find((r) => r.id === runtimeMode)?.label ?? "Auto-accept edits";

  const sendButtonStyle = chatMode ? "btn-primary" : "btn-secondary";

  return (
    <section
      aria-label="Message composer"
      className="relative mx-auto w-full max-w-[720px] shrink-0 bg-panel px-3 pt-1 pb-3"
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer?.files?.length) {
          void handleAddFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Popover for `/` slash commands or `@` file mentions */}
      {popoverState?.kind === "slash" && (
        <div
          className="absolute bottom-full left-3 right-3 mb-1.5 z-40 rounded-xl border border-border bg-panel max-h-56 overflow-y-auto p-1"
          style={{ boxShadow: "var(--shadow-2)" }}
        >
          <div className="px-2.5 py-1 text-[11px] font-medium text-muted flex items-center justify-between">
            <span>Commands</span>
            <span className="font-mono text-[10px]">Tab / Enter</span>
          </div>
          {popoverState.items.map((cmd, idx) => (
            <button
              key={cmd.name}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                applySlashCommand(cmd);
              }}
              className={`w-full px-2.5 py-1.5 rounded-lg text-left flex items-center justify-between gap-2 text-[12.5px] transition-colors ${
                idx === activePopoverIdx
                  ? "bg-accent-soft text-foreground-strong"
                  : "hover:bg-subtle text-foreground"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono font-medium text-accent shrink-0">/{cmd.name}</span>
                {cmd.argumentHint && (
                  <span className="font-mono text-[11px] text-muted truncate">
                    {cmd.argumentHint}
                  </span>
                )}
              </div>
              <span className="text-[11.5px] text-muted truncate">{cmd.description}</span>
            </button>
          ))}
        </div>
      )}

      {(popoverState?.kind === "mention" || popoverState?.kind === "actions") && (
        <div
          className="absolute bottom-full left-3 right-3 z-40 mb-1.5 overflow-hidden rounded-xl border border-border bg-panel"
          style={{ boxShadow: "var(--shadow-2)" }}
        >
          <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-[11px] text-muted">
            <span className="truncate font-medium">
              {mentionChoice?.label ?? "Mention a file, agent or thread"}
            </span>
            <span className="shrink-0">Tab / Enter</span>
          </div>
          <div
            id={`${menuId}-mentions`}
            role="listbox"
            aria-label="Mentions"
            className="max-h-48 overflow-y-auto p-1"
          >
            {popoverState.items.map((item, idx) => {
              const previous = popoverState.items[idx - 1];
              const group =
                typeof item === "string"
                  ? null
                  : item.kind === "file"
                    ? (typeof previous !== "object" || previous.kind !== "file") && "Project files"
                    : item.kind === "thread"
                      ? (typeof previous !== "object" || previous.kind !== "thread") && "Threads"
                      : (typeof previous !== "object" ||
                          previous.kind !== "agent" ||
                          previous.provider.id !== item.provider.id) &&
                        item.provider.name;
              const label = typeof item === "string" ? item : item.label;
              const selected = idx === activeOption;
              return (
                <div key={typeof item === "string" ? item : mentionToken(item)} role="presentation">
                  {group && (
                    <div className="truncate px-2 py-1 text-[11px] font-medium text-muted">
                      {group}
                    </div>
                  )}
                  <button
                    ref={selected ? scrollToSelectedOption : undefined}
                    id={`${menuId}-mention-${idx}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      typeof item === "string" ? selectMentionAction(idx) : selectMention(item)
                    }
                    className={`flex h-7 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs ${selected ? "bg-accent-soft text-foreground-strong" : "text-foreground hover:bg-subtle"}`}
                  >
                    {typeof item !== "string" &&
                      (item.kind === "file" ? (
                        <FileText className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                      ) : item.kind === "thread" ? (
                        <ChatsCircle className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
                      ) : (
                        <ProviderIcon
                          providerId={item.provider.id}
                          className="size-3.5 shrink-0 text-accent"
                        />
                      ))}
                    <span
                      className={`truncate ${typeof item !== "string" && item.kind === "file" ? "font-mono" : ""}`}
                    >
                      {label}
                    </span>
                    {typeof item !== "string" && item.kind === "agent" && !item.model && (
                      <span className="ml-auto shrink-0 text-muted">Agent</span>
                    )}
                    {typeof item !== "string" && item.kind === "thread" && (
                      <span className="ml-auto flex shrink-0 items-center gap-1 text-muted">
                        <ProviderIcon providerId={item.thread.providerId} className="size-3" />
                        {item.thread.status === "running" ? "Working" : "Thread"}
                      </span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {settingsMenu && (
        <div
          id={menuId}
          ref={menuRef}
          className={`absolute bottom-full mb-2 w-[330px] max-w-[calc(100%-24px)] max-h-[min(440px,55dvh)] overflow-y-auto z-40 ox-popover p-1.5 ${settingsMenu === "model" ? "right-3" : "left-3"}`}
          role="dialog"
          aria-label={settingsMenu === "model" ? "Agent and model" : "Thread settings"}
        >
          {settingsMenu === "model" ? (
            <>
              <div className="px-2.5 pt-1.5 pb-1 text-xs font-medium text-muted">Agent</div>
              {providers.map((p) => {
                const isCurrentProvider = p.id === currentProviderId;
                const availability = !p.installed
                  ? "Not found"
                  : !p.authenticated
                    ? "Sign in"
                    : null;
                const voice = VOICE_COLORS[p.id] ?? VOICE_COLORS.claude;
                return (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={isCurrentProvider}
                    onClick={() => void onChangeProvider(p.id)}
                    className={`w-full h-[30px] px-2.5 rounded-[6px] flex items-center gap-2 text-left transition-colors ${
                      isCurrentProvider
                        ? "bg-subtle text-foreground-strong"
                        : "hover:bg-subtle text-foreground"
                    }`}
                  >
                    <span style={{ color: voice.ink }} className="inline-flex shrink-0">
                      <ProviderIcon providerId={p.id} className="size-3.5" />
                    </span>
                    <span className="text-[12px] font-medium truncate">{p.name}</span>
                    <span className="ml-auto flex items-center gap-1.5 text-[11px] text-muted shrink-0">
                      {availability && <span>{availability}</span>}
                      {isCurrentProvider && (
                        <span
                          className="font-mono text-[12px] text-foreground-strong"
                          aria-hidden="true"
                        >
                          ✓
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}

              <div className="my-1 mx-1.5 h-px bg-border" />

              {models.length > 0 && (
                <>
                  <div className="px-2.5 pb-1 text-xs font-medium text-muted">Model</div>
                  <div className="space-y-0.5">
                    {models.map((model) => (
                      <button
                        key={model.id}
                        type="button"
                        aria-pressed={model.id === currentModel}
                        className={`flex h-7 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-xs ${model.id === currentModel ? "bg-accent-soft" : "hover:bg-subtle"}`}
                        onClick={() => {
                          void onChangeModel(model.id);
                          closeSettings();
                        }}
                      >
                        <span className="truncate">{model.name}</span>
                        {model.id === currentModel && <span aria-hidden="true">✓</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          ) : (
            <>
              {/* Effort */}
              {supportedEfforts.length > 0 && (
                <div className="h-[30px] px-2.5 flex items-center justify-between gap-2">
                  <span className="text-[12px] text-foreground shrink-0">Effort</span>
                  <div className="inline-flex p-0.5 rounded-[7px] bg-sunken gap-0.5">
                    {supportedEfforts.map((eff) => (
                      <button
                        key={eff}
                        type="button"
                        aria-pressed={currentEffort === eff}
                        onClick={() => void onChangeEffort(eff)}
                        className={`px-2 py-0.5 rounded-[5px] text-[11px] font-medium capitalize transition-colors ${
                          currentEffort === eff
                            ? "bg-panel text-foreground-strong shadow-xs"
                            : "text-muted hover:text-foreground"
                        }`}
                      >
                        {eff}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Mode: Build / Plan */}
              <div className="h-[30px] px-2.5 flex items-center justify-between gap-2">
                <span className="text-[12px] text-foreground">Mode</span>
                <div className="inline-flex p-0.5 rounded-[7px] bg-sunken gap-0.5">
                  {(["default", "plan"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={interactionMode === m}
                      onClick={() => void onChangeInteractionMode(m)}
                      className={`px-2.5 py-0.5 rounded-[5px] text-[11px] font-medium transition-colors ${
                        interactionMode === m
                          ? "bg-panel text-foreground-strong shadow-xs"
                          : "text-muted hover:text-foreground"
                      }`}
                    >
                      {m === "plan" ? "Plan" : "Build"}
                    </button>
                  ))}
                </div>
              </div>

              {/* Access (compact collapsible) */}
              <div>
                <button
                  type="button"
                  aria-expanded={accessMenuOpen}
                  onClick={() => setAccessMenuOpen((open) => !open)}
                  className="w-full h-[30px] px-2.5 rounded-[6px] flex items-center justify-between gap-2 text-[12px] text-foreground hover:bg-subtle transition-colors"
                >
                  <span>Permissions</span>
                  <span className="text-foreground-strong truncate">
                    {runtimeLabel} {accessMenuOpen ? "▾" : "▸"}
                  </span>
                </button>
                {accessMenuOpen && (
                  <div className="mt-0.5 mb-1 pl-2 space-y-0.5">
                    {RUNTIME_OPTIONS.map((opt) => {
                      const selected = runtimeMode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => {
                            void onChangeRuntimeMode(opt.id);
                            setAccessMenuOpen(false);
                          }}
                          className={`w-full h-[28px] px-2.5 rounded-[6px] text-left flex items-center justify-between gap-2 text-[12px] transition-colors ${
                            selected
                              ? "bg-subtle text-foreground-strong font-medium"
                              : "text-foreground hover:bg-subtle"
                          }`}
                        >
                          <span className="truncate">{opt.label}</span>
                          {selected && <span className="font-mono text-[11px]">✓</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Workspace */}
              {onOpenWorkspace && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenWorkspace();
                    closeSettings();
                  }}
                  className="w-full h-[30px] px-2.5 rounded-[6px] text-left flex items-center justify-between gap-2 text-[12px] text-foreground hover:bg-subtle transition-colors"
                >
                  <span>Workspace</span>
                  <span className="text-foreground-strong truncate">
                    {workspaceLabel ?? "Local"} ▸
                  </span>
                </button>
              )}

              {/* Compact context */}
              {onCompactContext && (
                <>
                  <div className="my-1 mx-1.5 h-px bg-border" />
                  <button
                    type="button"
                    disabled={
                      activeThread?.summary.status === "running" ||
                      activeThread?.summary.status === "waiting_input"
                    }
                    onClick={() => {
                      void onCompactContext();
                      closeSettings();
                    }}
                    className="w-full h-[30px] px-2.5 rounded-[6px] text-left flex items-center justify-between gap-2 text-[12px] text-foreground hover:bg-subtle transition-colors disabled:opacity-50"
                  >
                    <span>Compact context</span>
                    {compactLabel && (
                      <span className="font-mono text-[11.5px] text-muted">{compactLabel}</span>
                    )}
                  </button>
                  {activeThread?.summary.status === "running" && (
                    <p className="px-2.5 py-1 text-xs text-muted">
                      Available when the agent finishes responding.
                    </p>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}

      {/* Raised Rounded Composer Card */}
      <div
        className={`rounded-[12px] border-[1.5px] border-[var(--composer-border)] bg-[var(--composer-bg)] shadow-[var(--composer-shadow)] px-3 pt-2.5 pb-2 transition-colors ${
          dragOver ? "ring-2 ring-accent/30" : ""
        }`}
      >
        {/* Connected Context Chip, Build Log Chip & Image Attachments */}
        {(selectedLineRange ||
          contextChip ||
          latestBuildLogExcerpt ||
          captureCurrentPdf ||
          attachments.length > 0) && (
          <div className="pb-2 flex flex-wrap items-center gap-1.5">
            {(selectedLineRange ?? contextChip) && (
              <span
                className="inline-flex items-center gap-1.5 font-mono text-[11.5px] rounded-[6px] px-2 py-0.5"
                style={{
                  backgroundColor: (VOICE_COLORS[currentProviderId] ?? VOICE_COLORS.claude).tint,
                  color: (VOICE_COLORS[currentProviderId] ?? VOICE_COLORS.claude).text,
                }}
              >
                <span className="truncate max-w-[200px]">
                  {(selectedLineRange ?? contextChip)?.label}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (selectedLineRange) {
                      onRemoveSelectedLineRange?.();
                    } else {
                      setContextChip(null);
                    }
                  }}
                  className="p-0.5 rounded hover:bg-panel/40"
                  aria-label="Remove selection context"
                >
                  <X className="size-2.5" aria-hidden="true" />
                </button>
              </span>
            )}

            {latestBuildLogExcerpt && (
              <button
                type="button"
                aria-pressed={includeBuildLog}
                onClick={() => setIncludeBuildLog((prev) => !prev)}
                className={`font-mono text-[11.5px] rounded-[6px] px-2 py-0.5 border transition-colors ${
                  includeBuildLog
                    ? "bg-accent-soft border-accent text-accent font-medium"
                    : "bg-subtle border-border text-muted hover:text-foreground"
                }`}
              >
                build log
              </button>
            )}

            {captureCurrentPdf && supportsAttachment(currentProviderId, "application/pdf") && (
              <button
                type="button"
                disabled={readingAttachments}
                onClick={() =>
                  void readAttachments(async () => {
                    checkAttachmentLimits([{ size: 0 }]);
                    const input = await captureCurrentPdf();
                    checkAttachmentLimits([{ size: attachmentInputSize(input), mime: input.mime }]);
                    return [{ input }];
                  })
                }
                className="btn-ghost inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-xs disabled:opacity-40"
              >
                <FilePdf className="size-4" aria-hidden="true" />
                Include current PDF
              </button>
            )}

            {attachments.map((att) => (
              <div
                key={att.id}
                className="inline-flex h-7 max-w-full items-center gap-1 rounded-lg border border-border bg-subtle px-1.5 text-xs"
              >
                {att.input.mime.startsWith("image/") && att.input.dataUrl ? (
                  <button type="button" onClick={() => setLightboxImage(att)} className="shrink-0">
                    <Image
                      unoptimized
                      src={att.input.dataUrl}
                      alt={att.input.filename}
                      width={20}
                      height={20}
                      className="size-5 rounded object-cover"
                    />
                  </button>
                ) : (
                  <FileText className="size-3.5 shrink-0" aria-hidden="true" />
                )}
                {att.word ? (
                  <button
                    type="button"
                    className="min-w-0 truncate rounded px-1 hover:bg-panel"
                    onClick={() => setWordPreviewId(wordPreviewId === att.id ? null : att.id)}
                    aria-expanded={wordPreviewId === att.id}
                    title={`Preview ${att.input.filename}`}
                  >
                    <span className="font-mono">{att.input.filename}</span>
                    <span className="ml-2 text-muted">
                      {att.word.words.toLocaleString()} words
                      {att.word.pages ? ` · ~${att.word.pages} p.` : ""}
                    </span>
                  </button>
                ) : (
                  <span className="truncate font-mono" title={att.input.filename}>
                    {att.input.filename}
                  </span>
                )}
                <button
                  type="button"
                  disabled={readingAttachments}
                  onClick={() => {
                    setAttachments((prev) => prev.filter((item) => item.id !== att.id));
                    setAttachmentError(null);
                  }}
                  className="btn-ghost inline-flex size-5 shrink-0 items-center justify-center rounded"
                  aria-label={`Remove ${att.input.filename}`}
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            ))}
          </div>
        )}

        {wordPreview && (
          <textarea
            aria-label="Word document preview"
            readOnly
            rows={4}
            value={wordPreview.preview}
            className="mb-2 w-full resize-none rounded-lg border border-border bg-subtle p-2 text-xs text-foreground"
          />
        )}
        {hasWord && !destination && (
          <div className="mb-1 flex h-7 min-w-0 items-center gap-2 text-xs">
            {interactionMode === "plan" ? (
              <>
                <span className="truncate text-muted">Switch to Build to edit LaTeX.</span>
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => void onChangeInteractionMode("default")}
                  className="btn-secondary h-6 shrink-0 rounded-md px-2"
                >
                  Switch to Build
                </button>
              </>
            ) : !figureKind ? (
              <button
                type="button"
                disabled={!projectPath || readingAttachments || isRunning}
                onClick={() => void handleSubmit("auto", true)}
                className="btn-secondary h-6 max-w-full truncate rounded-md px-2"
              >
                {FILL_FROM_WORD}
              </button>
            ) : null}
          </div>
        )}
        {attachmentError && (
          <p role="alert" className="pb-1 text-[12px] text-foreground">
            {attachmentError}
          </p>
        )}

        {figureKind && (
          <div className="flex items-center gap-2 pb-2 text-xs text-muted">
            <label htmlFor={`${menuId}-figure-kind`}>Figure kind</label>
            <select
              id={`${menuId}-figure-kind`}
              value={figureKind}
              onChange={(event) => setFigureKind(event.target.value as FigureKind)}
              className="rounded border border-border bg-panel px-1 py-0.5 text-foreground"
            >
              <option value="tikz">TikZ / pgfplots inline</option>
              <option value="script">Script-generated PDF or PNG</option>
            </select>
            <button
              type="button"
              onClick={() => setFigureKind(null)}
              aria-label="Cancel figure request"
              className="hover:text-foreground"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        )}
        {routeThread && (
          <div className="mb-2 inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-border bg-accent-soft pl-2 pr-1 text-xs text-accent">
            <ArrowBendUpRight className="size-3.5 shrink-0" aria-hidden="true" />
            <ProviderIcon providerId={routeThread.providerId} className="size-3 shrink-0" />
            <span className="min-w-0 truncate" title={routeThread.title}>
              To {routeThread.title || "Untitled thread"}
            </span>
            <button
              type="button"
              aria-label="Remove thread destination"
              className="btn-ghost inline-flex size-5 shrink-0 items-center justify-center rounded"
              onClick={() => {
                setRouteThread(null);
                textareaRef.current?.focus();
              }}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        )}
        {destination && (
          <div className="mb-2 inline-flex h-7 max-w-full items-center gap-1.5 rounded-md border border-border bg-accent-soft pl-2 pr-1 text-xs text-accent">
            <ArrowBendUpRight className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate" title={destinationLabel}>
              {destinationLabel}
            </span>
            {supportedDestinationEfforts.includes(destination.reasoningEffort) ? (
              <select
                aria-label="Delegation effort"
                value={destination.reasoningEffort}
                className="max-w-20 shrink-0 truncate rounded bg-transparent text-xs outline-offset-1"
                onChange={(event) =>
                  setDestination({ ...destination, reasoningEffort: event.target.value })
                }
              >
                {supportedDestinationEfforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ))}
              </select>
            ) : (
              destination.reasoningEffort && (
                <span className="shrink-0">{destination.reasoningEffort}</span>
              )
            )}
            <CheckoutChoice
              key={activeThread?.summary.id}
              projectPath={projectPath}
              parent={activeThread?.summary}
              separate={Boolean(destination.separateCopy)}
              onChange={(separateCopy) => setDestination({ ...destination, separateCopy })}
              compact
            />
            <button
              type="button"
              aria-label="Remove delegation destination"
              className="btn-ghost inline-flex size-5 shrink-0 items-center justify-center rounded"
              onClick={() => {
                setDestination(null);
                textareaRef.current?.focus();
              }}
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        )}
        {delegateError && (
          <p role="alert" className="pb-1 text-xs text-error">
            {delegateError}
          </p>
        )}
        {/* Textarea */}
        <div className="mb-1.5 rounded-md px-1 focus-within:ring-1 focus-within:ring-accent">
          <textarea
            ref={textareaRef}
            spellCheck={spellCheck}
            onFocus={onAgentInteraction}
            value={text}
            onSelect={(event) => {
              const position = event.currentTarget.selectionStart;
              if (position !== cursor) {
                setCursor(position);
                setMentionChoice(null);
                setActivePopoverIdx(0);
              }
            }}
            aria-controls={
              popoverKind === "mention" || popoverKind === "actions"
                ? `${menuId}-mentions`
                : undefined
            }
            aria-activedescendant={
              popoverKind === "mention" || popoverKind === "actions" ? mentionOptionId : undefined
            }
            onChange={(e) => {
              setCursor(e.target.selectionStart);
              setMentionChoice(null);
              setDismissedPopoverKey(null);
              setActivePopoverIdx(0);
              setText(e.target.value);
              requestAnimationFrame(() => adjustTextareaHeight());
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            rows={1}
            disabled={!projectPath}
            readOnly={sendingDelegation}
            placeholder={
              !projectPath
                ? "Open a folder to start"
                : figureKind
                  ? "Describe the figure…"
                  : isRunning
                    ? providerObj?.supportsSteer
                      ? "Add instructions…"
                      : "Queue a message…"
                    : "Ask about your paper…"
            }
            aria-label="Agent prompt input"
            className="block w-full min-h-8 resize-none bg-transparent text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none leading-relaxed max-h-[180px]"
          />
        </div>

        {/* Seamless Bottom Control Row */}
        <div className="@container flex items-center gap-1.5 pt-1 min-w-0">
          {/* Left: Compact Model · Effort chip + Attach */}
          <div className="flex items-center gap-1 min-w-0 flex-1">
            <button
              ref={optionsButtonRef}
              type="button"
              aria-label="Thread settings"
              title="Thread settings"
              aria-haspopup="dialog"
              aria-expanded={settingsMenu === "options"}
              aria-controls={settingsMenu === "options" ? menuId : undefined}
              onClick={() => {
                if (settingsMenu !== "options") onAgentInteraction();
                setSettingsMenu(settingsMenu === "options" ? null : "options");
              }}
              className="btn-ghost inline-flex size-7 shrink-0 items-center justify-center rounded-lg"
            >
              <SlidersHorizontal className="size-4" aria-hidden="true" />
            </button>
            {chatMode && (
              <button
                type="button"
                disabled={!projectPath}
                aria-pressed={Boolean(figureKind)}
                onClick={() => {
                  setFigureKind(figureKind ? null : "tikz");
                  textareaRef.current?.focus();
                }}
                className="h-7 shrink-0 whitespace-nowrap rounded-[7px] px-2 text-[12px] text-muted hover:bg-subtle hover:text-foreground disabled:opacity-40"
              >
                Figure
              </button>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept={attachmentAccept(currentProviderId)}
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) {
                  void handleAddFiles(e.target.files, true);
                }
                e.target.value = "";
              }}
            />

            <button
              type="button"
              disabled={!projectPath || readingAttachments}
              onClick={() => fileInputRef.current?.click()}
              className="size-7 rounded-[7px] inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle disabled:opacity-40 transition-colors shrink-0"
              title="Attach files"
              aria-label="Attach files"
            >
              <Plus className="size-4" aria-hidden="true" />
            </button>
          </div>

          {/* Right: Usage + Send/Stop */}
          <div className="ml-auto flex min-w-0 items-center gap-2">
            {usageTrigger}
            {dictation.available && (
              <button
                type="button"
                disabled={!projectPath}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void dictation.toggle()}
                className="size-7 rounded-[7px] inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle disabled:opacity-40 transition-colors shrink-0 aria-pressed:bg-accent-soft aria-pressed:text-accent"
                title={dictation.title}
                aria-label={dictation.label}
                aria-pressed={dictation.active}
                aria-keyshortcuts={dictation.shortcut}
              >
                <Microphone className="size-4" aria-hidden="true" />
              </button>
            )}
            <button
              ref={modelButtonRef}
              type="button"
              aria-haspopup="dialog"
              aria-controls={settingsMenu === "model" ? menuId : undefined}
              aria-expanded={settingsMenu === "model"}
              onClick={() => {
                if (settingsMenu !== "model") onAgentInteraction();
                setSettingsMenu(settingsMenu === "model" ? null : "model");
              }}
              className={`h-7 px-1.5 @[270px]:px-2.5 rounded-[7px] bg-subtle inline-flex items-center gap-1.5 text-[12px] transition-colors min-w-0 ${
                settingsMenu === "model" ? "ring-1 ring-accent" : "hover:bg-sunken"
              }`}
              title={`${providerObj?.name ?? currentProviderId} · ${modelLabel}`}
              aria-label={`Agent and model: ${modelLabel}`}
            >
              <span
                style={{ color: (VOICE_COLORS[currentProviderId] ?? VOICE_COLORS.claude).ink }}
                className="inline-flex shrink-0 self-center"
              >
                <ProviderIcon providerId={currentProviderId} className="size-3.5" />
              </span>
              <span className="hidden @[330px]:inline-flex min-w-0 items-center gap-1.5">
                <span className="min-w-0 truncate max-w-[120px] font-medium text-foreground">
                  {modelLabel}
                </span>
              </span>
              <CaretDown className="size-2.5 opacity-75 shrink-0" aria-hidden="true" />
            </button>
            {projectPath && (
              <CheckoutChip
                separate={Boolean(destination?.separateCopy || activeThread?.summary.workspacePath)}
              />
            )}
            {isRunning && activeThread ? (
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => void onInterruptTurn(activeThread.summary.id).catch(() => {})}
                  className="size-7 rounded-[8px] border border-border-dark bg-panel text-foreground hover:bg-subtle inline-flex items-center justify-center transition-colors"
                  title="Stop response"
                  aria-label="Stop response"
                >
                  <Stop className="size-3" weight="fill" aria-hidden="true" />
                </button>
                {providerObj?.supportsSteer && !destination && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={!canSend}
                    onClick={() => void handleSubmit("queue")}
                    title="Send after the running turn"
                  >
                    Queue
                  </button>
                )}
                <button
                  type="button"
                  disabled={!canSend}
                  onClick={() => void handleSubmit(providerObj?.supportsSteer ? "steer" : "queue")}
                  className={`size-7 rounded-[8px] ${sendButtonStyle} inline-flex items-center justify-center disabled:opacity-40`}
                  title={
                    destination
                      ? "Queue delegation"
                      : providerObj?.supportsSteer
                        ? "Codex adds instructions to the running turn"
                        : "Claude sends this after the running turn"
                  }
                  aria-label={
                    destination
                      ? "Queue delegation"
                      : providerObj?.supportsSteer
                        ? "Send instructions"
                        : "Queue message"
                  }
                >
                  <ArrowUp className="size-3.5" weight="bold" aria-hidden="true" />
                </button>
              </div>
            ) : compact ? (
              <button
                type="button"
                disabled={!canSend}
                onClick={() => void handleSubmit("auto")}
                className={`h-7 whitespace-nowrap px-3 rounded-[8px] text-[12.5px] font-semibold ${sendButtonStyle} inline-flex items-center justify-center disabled:opacity-40 shrink-0`}
                title={
                  destination
                    ? "Send to new subthread (Enter)"
                    : routeThread
                      ? "Send to the chosen thread (Enter)"
                      : "Send message (Enter)"
                }
              >
                Send
              </button>
            ) : (
              <button
                type="button"
                disabled={!canSend}
                onClick={() => void handleSubmit("auto")}
                className={`size-7 rounded-[8px] ${sendButtonStyle} inline-flex items-center justify-center disabled:opacity-40 shrink-0`}
                title={
                  destination
                    ? "Send to new subthread (Enter)"
                    : routeThread
                      ? "Send to the chosen thread (Enter)"
                      : "Send message (Enter)"
                }
                aria-label={
                  destination
                    ? "Send to new subthread"
                    : routeThread
                      ? "Send to thread"
                      : "Send message"
                }
              >
                <ArrowUp className="size-3.5" weight="bold" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap justify-center gap-x-3.5 gap-y-0.5 whitespace-nowrap text-[11px] text-muted mt-1.5 select-none">
        <span>@ mention</span>
        <span>/ command</span>
        <span>⇧↵ newline</span>
      </div>

      {queuedMessages.length > 0 && activeThread && (
        <ul aria-label="Queued messages" className="mt-1 max-h-32 space-y-1 overflow-y-auto">
          {queuedMessages.map((item, index) => (
            <li
              key={item.id}
              className="flex h-8 min-w-0 items-center gap-1 rounded-lg border border-border bg-panel px-2 text-xs"
            >
              <span
                className="shrink-0 text-muted"
                title={
                  item.error ??
                  [
                    item.destination ? "New subthread" : item.target?.workspace,
                    item.destination?.model ?? item.target?.model,
                    item.attachments.length ? `${item.attachments.length} attachments` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                }
              >
                {item.error ? "Send failed" : item.destination ? "Queued subthread" : "Queued"}
              </span>
              <input
                className="min-w-0 flex-1 truncate bg-transparent px-1 text-foreground"
                aria-label="Edit queued message"
                title="Edit queued message"
                key={item.content}
                defaultValue={item.content}
                onBlur={(event) => {
                  const content = event.currentTarget.value;
                  if (content !== item.content && (content.trim() || item.attachments.length)) {
                    onChangeQueue(activeThread.summary.id, item.id, "edit", content);
                  } else {
                    event.currentTarget.value = item.content;
                  }
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    event.currentTarget.value = item.content;
                    event.currentTarget.blur();
                  }
                }}
              />
              {item.error && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => onChangeQueue(activeThread.summary.id, item.id, "retry")}
                >
                  Retry
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={index === 0}
                aria-label="Move queued message up"
                title="Move up"
                onClick={() => onChangeQueue(activeThread.summary.id, item.id, "up")}
              >
                ↑
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                aria-label="Remove queued message"
                title="Remove"
                onClick={() => onChangeQueue(activeThread.summary.id, item.id, "remove")}
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {/* Image Lightbox Preview */}
      {lightboxImage?.input.dataUrl && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-6 modal-overlay">
          <button
            type="button"
            aria-label="Close image preview"
            onClick={() => setLightboxImage(null)}
            className="fixed inset-0 cursor-default"
          />
          <div
            className="relative z-10 rounded-2xl border border-border bg-panel max-w-2xl max-h-[85vh] flex flex-col overflow-hidden modal-content"
            style={{ boxShadow: "var(--shadow-3)" }}
          >
            <div className="px-4 py-2.5 border-b border-border flex items-center justify-between gap-4">
              <span className="text-xs font-mono text-foreground truncate">
                {lightboxImage.input.filename}
              </span>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="size-7 rounded-lg inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle"
                aria-label="Close image preview"
              >
                <X className="size-4" aria-hidden="true" />
              </button>
            </div>
            <div className="p-3 overflow-auto">
              <Image
                unoptimized
                src={lightboxImage.input.dataUrl}
                alt={lightboxImage.input.filename}
                width={800}
                height={600}
                className="max-w-full max-h-[70vh] w-auto h-auto rounded-lg object-contain mx-auto"
              />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
