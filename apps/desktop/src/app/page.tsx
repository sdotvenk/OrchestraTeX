"use client";

import type { FileNode, GitLogEntry, GitStatus } from "@orchestratex/shared";
import { convertFileSrc, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { motion, useReducedMotion } from "framer-motion";
import dynamic from "next/dynamic";
import Image from "next/image";
import { useTheme } from "next-themes";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentDraftInjection } from "@/components/agent/agent-composer";
import {
  ChatScoreDock,
  SCORE_DOCK_DEFAULT_HEIGHT,
  SCORE_DOCK_MAX_HEIGHT,
  SCORE_DOCK_MIN_HEIGHT,
} from "@/components/agent/chat-score-dock";
import { ChatThreadList } from "@/components/agent/chat-thread-list";
import { CheckoutChip } from "@/components/agent/checkout-choice";
import { DelegateDialog } from "@/components/agent/delegate-dialog";
import { ProviderIcon } from "@/components/agent/icons";
import { NewThreadDialog } from "@/components/agent/new-thread-dialog";
import { OrchestrationSidebar } from "@/components/agent/orchestration-sidebar";
import { ProjectInspector, type ScheduleThreadInput } from "@/components/agent/project-inspector";
import { UsageDashboard, type UsageDashboardActions } from "@/components/agent/usage-dashboard";
import { flattenFileNodes } from "@/components/agent/utils";
import { WorkspaceChanges } from "@/components/agent/workspace-changes";
import {
  BuildActivityDrawer,
  type BuildActivityTab,
} from "@/components/editor/build-activity-drawer";
import { CommentsPanel } from "@/components/editor/comments-panel";
import {
  type DockviewPanelItem,
  DockviewPanelLayout,
} from "@/components/editor/dockview-panel-layout";
import { EditorErrorBoundary } from "@/components/editor/editor-error-boundary";
import { EditorSkeleton } from "@/components/editor/editor-skeleton";
import { GitHubPublishDialog } from "@/components/editor/github-publish-dialog";
import { formatCheckpointTime } from "@/components/editor/history-diff-utils";
import { HistoryWorkspace } from "@/components/editor/history-workspace";
import { HomeWorkspace, type ProjectThreadCounts } from "@/components/editor/home-workspace";
import type { PdfHighlightTarget } from "@/components/editor/pdf-viewer";
import { ProjectSwitcher } from "@/components/editor/project-switcher";
import { QuickInsert } from "@/components/editor/quick-insert";
import { ScoreDrawer } from "@/components/editor/score-drawer";
import { FileSidebarPanel } from "@/components/editor/sidebar-file-panel";
import { SidebarOutlinePanel } from "@/components/editor/sidebar-outline-panel";
import { StatusBar } from "@/components/editor/status-bar";
import { TerminalPanel } from "@/components/editor/terminal-panel";
import { VisualEditor } from "@/components/editor/visual-editor";
import {
  LaTeXInstallPrompt,
  LaTeXSettingsDialog,
  MainFileSelectionDialog,
} from "@/components/latex";
import { CommandPalette, type CommandPaletteItem } from "@/components/ui/command-palette";
import { InputDialog } from "@/components/ui/input-dialog";
import { Modal } from "@/components/ui/modal";
import {
  TabBar,
  type TabDragEndPayload,
  type TabDragMovePayload,
  type TabItem,
  type TabReorderPosition,
} from "@/components/ui/tab-bar";
import { THEMES, ThemePicker } from "@/components/ui/theme-picker";
import { useToast } from "@/components/ui/toast";
import { ToolbarMenu, type ToolbarMenuItem } from "@/components/ui/toolbar-menu";
import { useWindowChrome, WindowControls } from "@/components/ui/window-controls";
import { useAgent, useAgentSettings } from "@/lib/agent";
import type { DelegateDraft } from "@/lib/agent/delegate-task";
import { type AttributedEdit, projectRelativePath } from "@/lib/agent/edit-attribution";
import { formatProviderDisplayName } from "@/lib/agent/model-display";
import {
  type ProposalBuild,
  type ProposalPreview,
  type ProposalRevisionReceipt,
  proposalRevisionCheckpoint,
} from "@/lib/agent/proposal";
import type { ScoreMark } from "@/lib/agent/score";
import { getThreadFamily } from "@/lib/agent/thread-lineage";
import type { MessageSearchHit, MessageSearchTarget } from "@/lib/agent/thread-search";
import type { ThreadHandoff } from "@/lib/agent/thread-seed";
import {
  type AgentProviderId,
  type AgentThread,
  type AttachmentInput,
  agentProviderName,
  type ThreadSummary,
  type WorkspaceMode,
} from "@/lib/agent/types";
import { computeDateRange, queryUsageLog } from "@/lib/agent/usage-dashboard";
import { useAgentEdits } from "@/lib/agent/use-agent-edits";
import { useOrchestration } from "@/lib/agent/use-orchestration";
import { useScore } from "@/lib/agent/use-score";
import { useTurnBuilds } from "@/lib/agent/use-turn-builds";
import {
  buildCommentPrompt,
  COMMENTS_FILE_PATH,
  type CommentRange,
  CommentRegistry,
  createAnchor,
  isCommentSource,
  loadCommentSources,
  type ReviewComment,
  reanchor,
  reconcileDispatchComments,
} from "@/lib/comments";
import { type CommentMarker, markerFromSync } from "@/lib/comments/markers";
import { useCommentTurnResolution } from "@/lib/comments/use-comment-turn-resolution";
import { useEditorSettings } from "@/lib/editor";
import { mayHaveNewContents } from "@/lib/editor/file-change";
import { getTopBarState, titleBarLayout } from "@/lib/editor/top-bar";
import { VOICE_COLORS } from "@/lib/editor/voice-colors";
import {
  type BibEntry,
  countLatexWords,
  findMainTexFile,
  findTexFiles,
  type LabelEntry,
  type LatexWordCountResult,
  LIVE_DRAFT_DELAY_MS,
  parseBibTeXEntries,
  parseLatexLabels,
  useLatexCompiler,
  useLatexSettings,
} from "@/lib/latex";
import { isLiveEngineArtifact } from "@/lib/latex/live-engine";
import {
  findMissingFileSuggestion,
  type RecentRenameRecord,
} from "@/lib/latex/missing-file-suggestions";
import { documentStart, filterFigureFiles } from "@/lib/latex/quick-insert";
import { planRenameReferences } from "@/lib/latex/rename-references";
import {
  type TexpressoForwardPosition,
  type TexpressoHighlight,
  type TexpressoPage,
  texpressoImageMode,
} from "@/lib/latex/texpresso-preview";
import type { LatexDiagnostic, MainFileDetectionResult, SynctexResult } from "@/lib/latex/types";
import { pathSync, pathsEqual } from "@/lib/path";
import { projectDataTrust, readReviewFile, writeReviewFile } from "@/lib/project-data/trust";
import { useRecentProjects } from "@/lib/recent-projects";
import { useTauriDaemon } from "@/lib/tauri";
import type { RenameReferenceUpdate } from "@/lib/tauri/use-tauri-daemon";
import { checkForUpdate } from "@/lib/update";

const PdfViewer = dynamic(
  () => import("@/components/editor/pdf-viewer").then((mod) => mod.PdfViewer),
  { ssr: false },
);

function isLatexBuildInput(path: string) {
  return /\.(?:tex|bib|sty|cls|cfg|def|bbx|cbx|png|jpe?g|eps|svg|pdf)$/i.test(path);
}

const PdfReviewImportDialog = dynamic(
  () =>
    import("@/components/editor/pdf-review-import-dialog").then((mod) => mod.PdfReviewImportDialog),
  { ssr: false },
);
const LivePdfPreview = dynamic(
  () => import("@/components/editor/live-pdf-preview").then((mod) => mod.LivePdfPreview),
  { ssr: false },
);

import {
  ArrowLeftIcon,
  CaretRightIcon,
  DotsThreeIcon,
  GearIcon,
  HouseIcon,
  MagnifyingGlassIcon,
  SidebarSimpleIcon,
} from "@phosphor-icons/react";

type EditorViewMode = "file" | "git-diff";
const WORKSPACE_VIEWS = ["write", "agents", "history"] as const;
type GitDiffPreviewState = {
  path: string;
  staged: boolean;
  content: string;
  isLoading: boolean;
  error: string | null;
};

type SplitPaneSide = "left" | "right";
type DragSourcePane = "primary" | "split";

type SplitPaneState = {
  side: SplitPaneSide;
  openTabs: string[];
  selectedFile?: string;
  content: string;
  isLoading: boolean;
  error: string | null;
  binaryPreviewUrl: string | null;
  pdfRefreshKey: number;
};

type ParsedUnifiedDiff = {
  original: string;
  modified: string;
  added: number;
  removed: number;
  hasRenderableHunks: boolean;
  isBinary: boolean;
};

function parseUnifiedDiffContent(content: string): ParsedUnifiedDiff {
  const normalized = content.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const originalLines: string[] = [];
  const modifiedLines: string[] = [];
  let inHunk = false;
  let added = 0;
  let removed = 0;
  let isBinary = false;

  for (const line of lines) {
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      isBinary = true;
    }

    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }

    if (!inHunk) continue;
    if (line === "\\ No newline at end of file") continue;

    if (line.startsWith("+") && !line.startsWith("+++")) {
      modifiedLines.push(line.slice(1));
      added += 1;
      continue;
    }

    if (line.startsWith("-") && !line.startsWith("---")) {
      originalLines.push(line.slice(1));
      removed += 1;
      continue;
    }

    if (line.startsWith(" ")) {
      const contextLine = line.slice(1);
      originalLines.push(contextLine);
      modifiedLines.push(contextLine);
      continue;
    }

    if (line.length === 0) {
      originalLines.push("");
      modifiedLines.push("");
    }
  }

  return {
    original: originalLines.join("\n"),
    modified: modifiedLines.join("\n"),
    added,
    removed,
    hasRenderableHunks: originalLines.length > 0 || modifiedLines.length > 0,
    isBinary,
  };
}

type TreeNode = {
  path: string;
  type: "file" | "directory";
  children?: TreeNode[];
};

function buildBasenameIndex(nodes: TreeNode[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  const stack = [...nodes];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.type === "file") {
      const name = pathSync.basename(node.path);
      const existing = index.get(name);
      if (existing) {
        existing.push(node.path);
      } else {
        index.set(name, [node.path]);
      }
    }

    if (node.children && node.children.length > 0) {
      stack.push(...node.children);
    }
  }

  return index;
}

const AI_COMMIT_DIFF_LIMIT = 30000;

function collectRelativeFilesByExt(
  nodes: import("@orchestratex/shared").FileNode[],
  projectRoot: string,
  extRegex: RegExp,
): string[] {
  const normRoot = projectRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const out: string[] = [];
  const visit = (items: import("@orchestratex/shared").FileNode[]) => {
    for (const n of items) {
      if (n.type === "file") {
        const norm = n.path.replace(/\\/g, "/");
        const rel = norm.startsWith(`${normRoot}/`) ? norm.slice(normRoot.length + 1) : norm;
        if (extRegex.test(rel)) out.push(rel);
      }
      if (n.children?.length) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

function sanitizeAiCommitMessage(raw: string): string {
  let text = raw.trim();

  text = text.replace(/^```[a-zA-Z]*\s*/m, "");
  text = text.replace(/\s*```$/, "");
  text = text.replace(/^commit message\s*[:：]\s*/i, "");

  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }

  return text.trim();
}

function buildAiCommitPrompt(diff: string, scope: "staged" | "unstaged"): string {
  return [
    `Generate a git commit message from the following ${scope} changes.`,
    "Do not call tools. Only output the final commit message.",
    "Output rules:",
    "1. Return only the commit message text, no markdown and no code block.",
    "2. First line is a concise subject in imperative mood, <= 72 chars.",
    "3. Add a short body only when necessary.",
    "",
    "Diff:",
    diff,
  ].join("\n");
}

const MonacoEditor = dynamic(
  () => import("@/components/editor/monaco-editor").then((mod) => mod.MonacoEditor),
  { ssr: false },
);

const GitMonacoDiffEditor = dynamic(
  () => import("@/components/editor/monaco-diff-editor").then((mod) => mod.MonacoDiffEditor),
  {
    ssr: false,
    loading: () => <EditorSkeleton className="h-full" />,
  },
);

const AgentPanel = dynamic(
  () => import("@/components/agent/agent-panel").then((mod) => mod.AgentPanel),
  {
    ssr: false,
    loading: () => <AgentPanelSkeleton />,
  },
);

const AgentErrorBoundary = dynamic(
  () => import("@/components/agent/agent-error-boundary").then((mod) => mod.AgentErrorBoundary),
  { ssr: false },
);

const MIN_PANEL_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 480;
const MINIMIZED_SIDEBAR_WIDTH = 40;
const MIN_SOURCE_WIDTH = 360;
const MIN_PDF_WIDTH = 280;
const WORKSPACE_INSET = 16;
const SIDEBAR_GAP = 8;
const SIDEBAR_SPLITTER_WIDTH = 2;
const PDF_SPLITTER_SPACE = 12;
const MIN_WRITE_PANE_WIDTH = MIN_SOURCE_WIDTH + PDF_SPLITTER_SPACE;

function SidebarRailButton({
  icon: Icon,
  label,
  shortcut,
  onClick,
}: {
  icon: typeof GearIcon;
  label: string;
  shortcut?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={shortcut ? `${label} (${shortcut})` : undefined}
      className="group relative inline-flex size-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-subtle hover:text-foreground active:bg-accent-soft active:text-accent focus-visible:outline-2 focus-visible:outline-accent motion-reduce:transition-none"
    >
      <Icon className="size-4" aria-hidden="true" />
      <span
        aria-hidden="true"
        className="pointer-events-none invisible absolute left-full top-1/2 z-30 ml-2 -translate-y-1/2 whitespace-nowrap rounded-lg border border-border bg-panel px-2 py-1 text-xs text-foreground shadow-sm group-hover:visible group-focus-visible:visible"
      >
        {label}
        {shortcut ? ` (${shortcut})` : ""}
      </span>
    </button>
  );
}

/** "Claude" rather than "Claude Code" where space is tight. */
function shortProviderName(id: AgentProviderId) {
  return id === "claude" ? "Claude" : agentProviderName(id);
}

export default function EditorPage() {
  const editorSettings = useEditorSettings();
  const daemon = useTauriDaemon({
    gitAutoFetchEnabled: editorSettings.settings.gitAutoFetchEnabled,
    gitAutoFetchIntervalMs: editorSettings.settings.gitAutoFetchIntervalSeconds * 1000,
  });
  const prefersReducedMotion = useReducedMotion();
  const { toast } = useToast();
  const recentProjects = useRecentProjects();

  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [showComments, setShowComments] = useState(false);
  const [pdfImport, setPdfImport] = useState<CommentRegistry | null>(null);
  const [pdfPlacement, setPdfPlacement] = useState<{
    registry: CommentRegistry;
    id: string;
    returnToChat: boolean;
  } | null>(null);
  const [commentMarkers, setCommentMarkers] = useState<{
    artifactPath: string;
    revision: number;
    markers: CommentMarker[];
  } | null>(null);
  const [focusedComment, setFocusedComment] = useState<{ id: string; request: number } | null>(
    null,
  );
  const [commentDraft, setCommentDraft] = useState<{
    file: string;
    text: string;
    range: CommentRange;
  } | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [commentReview, setCommentReview] = useState<{
    registry: CommentRegistry;
    raw: string | null;
  } | null>(null);
  const commentRegistry = useMemo(() => {
    const project = daemon.projectPath;
    if (!project) return null;
    return new CommentRegistry({
      read: (path) => readReviewFile(project, path),
      save: (expected, value) => writeReviewFile(project, COMMENTS_FILE_PATH, expected, value),
      trust: projectDataTrust(project, COMMENTS_FILE_PATH),
    });
  }, [daemon.projectPath]);
  const commentRegistryRef = useRef<CommentRegistry | null>(null);
  commentRegistryRef.current = commentRegistry;
  const commentReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const processedCommentFileChangeRef = useRef(daemon.lastFileChange);
  useEffect(() => {
    setComments([]);
    setCommentDraft(null);
    setPdfImport(null);
    setPdfPlacement(null);
    if (!commentRegistry) return;
    let active = true;
    const unsubscribe = commentRegistry.subscribe(() => {
      if (active) setComments(commentRegistry.list());
    });
    void commentRegistry.load().catch((error: unknown) => {
      if (active) toast(`Could not load comments: ${String(error)}`, "error");
    });
    return () => {
      active = false;
      unsubscribe();
      if (commentReloadTimerRef.current) {
        clearTimeout(commentReloadTimerRef.current);
        commentReloadTimerRef.current = null;
      }
    };
  }, [commentRegistry, toast]);
  useEffect(() => {
    if (!daemon.lastFileChange || processedCommentFileChangeRef.current === daemon.lastFileChange) {
      return;
    }
    processedCommentFileChangeRef.current = daemon.lastFileChange;
    if (!commentRegistry || daemon.lastFileChange.kind === "access") return;
    const relative =
      (daemon.projectPath
        ? projectRelativePath(daemon.projectPath, daemon.lastFileChange.path)
        : null) ?? daemon.lastFileChange.path.replace(/\\/g, "/");
    if (
      relative !== COMMENTS_FILE_PATH &&
      !(relative === ".orchestratex" && daemon.lastFileChange.kind === "remove")
    ) {
      return;
    }
    if (commentReloadTimerRef.current) clearTimeout(commentReloadTimerRef.current);
    const registry = commentRegistry;
    commentReloadTimerRef.current = setTimeout(() => {
      commentReloadTimerRef.current = null;
      void registry.reload().catch((error: unknown) => {
        if (commentRegistryRef.current === registry) {
          toast(`Could not load comments: ${String(error)}`, "error");
        }
      });
    }, 150);
  }, [daemon.lastFileChange, daemon.projectPath, commentRegistry, toast]);
  const reportCommentError = useCallback(
    (error: unknown) => toast(`Could not save comment: ${String(error)}`, "error"),
    [toast],
  );
  const commentTurns = useCommentTurnResolution(
    daemon.projectPath,
    commentRegistry,
    reportCommentError,
  );

  const [selectedFile, setSelectedFile] = useState<string>();
  const [failedSourceWrites, setFailedSourceWrites] = useState<Record<string, string>>({});
  const [recentRenames, setRecentRenames] = useState<RecentRenameRecord[]>([]);
  const [fileContent, setFileContent] = useState<string>("");
  const [editorViewMode, setEditorViewMode] = useState<EditorViewMode>("file");
  const [gitDiffPreview, setGitDiffPreview] = useState<GitDiffPreviewState | null>(null);
  const [historyDiffPreview, setHistoryDiffPreview] = useState<GitDiffPreviewState | null>(null);
  const [selectedHistoryCommit, setSelectedHistoryCommit] = useState<GitLogEntry | null>(null);
  const [historyCommitDiff, setHistoryCommitDiff] = useState<{
    entry: GitLogEntry;
    content: string;
    isLoading: boolean;
    error: string | null;
  } | null>(null);
  const [worktreeGitLog, setWorktreeGitLog] = useState<GitLogEntry[]>([]);
  const [splitPane, setSplitPane] = useState<SplitPaneState | null>(null);
  const [splitDropHint, setSplitDropHint] = useState<SplitPaneSide | null>(null);
  const [openTabs, setOpenTabs] = useState<string[]>([]);
  const [binaryPreviewUrl, setBinaryPreviewUrl] = useState<string | null>(null);
  const [pdfRefreshKey, _setPdfRefreshKey] = useState(0);
  const [pendingGoToLine, setPendingGoToLineRequest] = useState<{
    line: number;
    id: number;
  } | null>(null);
  const setPendingGoToLine = useCallback((line: number) => {
    setPendingGoToLineRequest((previous) =>
      line > 0 ? { line, id: (previous?.id ?? 0) + 1 } : null,
    );
  }, []);
  const [showSidebar, setShowSidebar] = useState(false);
  const [showRightPanel, setShowRightPanel] = useState(false);
  const [buildActivityTab, setBuildActivityTab] = useState<BuildActivityTab>("score");
  const [buildActivityCollapsed, setBuildActivityCollapsed] = useState(true);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const showTerminal = !buildActivityCollapsed && buildActivityTab === "terminal";
  const openBuildActivity = useCallback((tab: BuildActivityTab) => {
    setBuildActivityTab(tab);
    setBuildActivityCollapsed(false);
    if (tab === "terminal") setTerminalMounted(true);
  }, []);
  const [sidebarWidth, setSidebarWidth] = useState(280);
  const [rightPanelWidth, setRightPanelWidth] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("rightPanelWidth");
      return saved ? parseInt(saved, 10) : 560;
    }
    return 560;
  });
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [windowHeight, setWindowHeight] = useState(900);
  useEffect(() => {
    const onResize = () => {
      setWindowWidth(window.innerWidth);
      setWindowHeight(window.innerHeight);
    };
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [resizing, setResizing] = useState<"sidebar" | "right" | "preview" | null>(null);
  const [workspaceView, setWorkspaceView] = useState<"write" | "agents" | "history">("write");
  const [showUsageDashboard, setShowUsageDashboard] = useState(false);
  const [usageActions, setUsageActions] = useState<UsageDashboardActions | null>(null);
  const [showHomeWorkspace, setShowHomeWorkspace] = useState(false);
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("ide");
  const [welcomeModeChoice, setWelcomeModeChoice] = useState(false);
  useEffect(() => {
    try {
      const saved =
        localStorage.getItem(
          daemon.projectPath ? `workspace-mode:${daemon.projectPath}` : "workspace-mode:last",
        ) ?? localStorage.getItem("workspace-mode:last");
      setWorkspaceMode(saved === "chat" ? "chat" : "ide");
      setWelcomeModeChoice(localStorage.getItem("workspace-mode:chosen") !== "yes");
    } catch {
      /* Storage may be unavailable. */
    }
  }, [daemon.projectPath]);
  const changeWorkspaceMode = useCallback(
    (mode: WorkspaceMode) => {
      setWorkspaceMode(mode);
      setWelcomeModeChoice(false);
      try {
        localStorage.setItem("workspace-mode:last", mode);
        localStorage.setItem("workspace-mode:chosen", "yes");
        if (daemon.projectPath) localStorage.setItem(`workspace-mode:${daemon.projectPath}`, mode);
      } catch {
        /* Keep the choice for this session. */
      }
    },
    [daemon.projectPath],
  );
  const topBar = getTopBarState({
    hasProject: Boolean(daemon.projectPath),
    home: showHomeWorkspace,
    usage: showUsageDashboard,
    mode: workspaceMode,
    view: workspaceView,
  });
  const windowChrome = useWindowChrome();
  const [isMac, setIsMac] = useState(false);
  const [macTrafficLightInset, setMacTrafficLightInset] = useState(false);
  useEffect(() => {
    const mac = /Mac/i.test(navigator.platform || navigator.userAgent);
    setIsMac(mac);
    setMacTrafficLightInset(mac && isTauri());
  }, []);
  const { setTheme } = useTheme();
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showProjectMenu, setShowProjectMenu] = useState(false);
  const [showActivityMenu, setShowActivityMenu] = useState(false);
  const [showLayoutMenu, setShowLayoutMenu] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const layoutRef = useRef<HTMLDivElement>(null);
  const usageOrigin = useRef<HTMLElement | null>(null);
  const paletteOrigin = useRef<HTMLElement | null>(null);
  const focusMore = useCallback(() => moreRef.current?.querySelector("button")?.focus(), []);
  const closeUsage = useCallback(() => {
    setShowUsageDashboard(false);
    setUsageActions(null);
    requestAnimationFrame(() => {
      if (usageOrigin.current?.isConnected) usageOrigin.current.focus();
      else {
        const heading = document.querySelector<HTMLElement>(
          '#home-heading, #chat-project-threads, [role="tab"][aria-selected="true"]',
        );
        if (heading) heading.focus();
        else focusMore();
      }
    });
  }, [focusMore]);
  const openPalette = useCallback(() => {
    paletteOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setShowCommandPalette(true);
  }, []);
  const closePalette = useCallback(() => {
    setShowCommandPalette(false);
    paletteOrigin.current?.focus();
  }, []);
  const [showThreadHistory, setShowThreadHistory] = useState(false);
  const [newThreadRequest, setNewThreadRequest] = useState<{
    project: string;
    onCreated?: () => void;
    handoff?: ThreadHandoff;
  } | null>(null);
  const [mergePreview, setMergePreview] = useState<{
    dir: string;
    workspace: string;
    targetBranch: string;
    heads: { project: string; copy: string };
    diff: string;
  } | null>(null);
  const [mergePending, setMergePending] = useState(false);
  const [mergeError, setMergeError] = useState("");
  const [checkoutMenuOpen, setCheckoutMenuOpen] = useState(false);
  const [showCloneDialog, setShowCloneDialog] = useState(false);
  const [openingThread, setOpeningThread] = useState<ThreadSummary | null>(null);
  const [worktreeGitStatus, setWorktreeGitStatus] = useState<GitStatus | null>(null);
  const [pullRequestDraft, setPullRequestDraft] = useState<ThreadSummary | null>(null);
  const toggleTerminal = useCallback(() => {
    setWorkspaceView("write");
    if (showTerminal && workspaceView === "write") setBuildActivityCollapsed(true);
    else openBuildActivity("terminal");
  }, [openBuildActivity, showTerminal, workspaceView]);
  const [showSettledThreads, setShowSettledThreads] = useState(false);
  const [todayUsageByProvider, setTodayUsageByProvider] = useState<
    Array<{ providerId: AgentProviderId; tokens: number }>
  >([]);
  const [todayCachePercent, setTodayCachePercent] = useState<number | null>(null);
  const [highlightedFile, _setHighlightedFile] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState("");
  const [isGeneratingCommitMessageAI, setIsGeneratingCommitMessageAI] = useState(false);
  const [createDialog, setCreateDialog] = useState<{
    type: "file" | "directory";
  } | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [showLatexSettings, setShowLatexSettings] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<
    "build" | "editor" | "agents" | "about"
  >("build");

  const [showLivePreview, setShowLivePreview] = useState(false);
  const compactAgents = windowWidth < 1180;
  const [chatPdfPreference, setShowChatPdf] = useState<boolean | null>(null);
  const [chatThreadsPreference, setShowChatThreads] = useState<boolean | null>(null);
  const chatThreadsToggle = useRef<HTMLButtonElement>(null);
  const [compactChatPane, setCompactChatPane] = useState<"threads" | "pdf" | null>(null);
  const [compactIdePane, setCompactIdePane] = useState<"threads" | "details" | null>(null);
  const showChatPdf = compactAgents ? compactChatPane === "pdf" : (chatPdfPreference ?? true);
  const showChatThreads = compactAgents
    ? compactChatPane === "threads"
    : (chatThreadsPreference ?? true);
  const [proposal, setProposal] = useState<ProposalPreview | null>(null);
  const [proposalAction, setProposalAction] = useState<"accepting" | "revising" | null>(null);
  const revisionListener = useRef<(() => void) | null>(null);
  const [proposalView, setProposalView] = useState<"current" | "proposed">("current");
  const [proposalBuilding, setProposalBuilding] = useState(false);
  const proposalRequest = useRef(0);
  const proposalThread = useRef<string | null>(null);
  const closeProposal = useCallback(() => {
    proposalRequest.current += 1;
    revisionListener.current?.();
    revisionListener.current = null;
    setProposalAction(null);
    const threadId = proposalThread.current;
    proposalThread.current = null;
    setProposal(null);
    setProposalView("current");
    setProposalBuilding(false);
    if (threadId) return invoke("proposal_preview_close", { threadId }).catch(console.error);
    return Promise.resolve();
  }, []);
  useEffect(() => {
    const project = daemon.projectPath;
    return () => {
      if (project) void closeProposal();
    };
  }, [daemon.projectPath, closeProposal]);
  const toggleChatPdf = useCallback(() => {
    if (proposalThread.current && showChatPdf) void closeProposal();
    if (compactAgents) setCompactChatPane((pane) => (pane === "pdf" ? null : "pdf"));
    else setShowChatPdf((visible) => !(visible ?? true));
  }, [closeProposal, compactAgents, showChatPdf]);
  const [visualMode, setVisualMode] = useState(false);
  const [pendingSnippet, setPendingSnippet] = useState<{
    id: number;
    filePath: string;
    before: string;
    after: string;
    placeholder?: string;
    replaceSelection?: boolean;
    addGraphicx?: boolean;
  } | null>(null);
  const snippetCounterRef = useRef(0);
  const triggerLatexSnippet = useCallback(
    (before: string, after: string, placeholder?: string, replaceSelection?: boolean) => {
      if (!selectedFile) return;
      if (visualMode) setVisualMode(false);
      snippetCounterRef.current += 1;
      setPendingSnippet({
        id: snippetCounterRef.current,
        filePath: selectedFile,
        before,
        after,
        placeholder,
        replaceSelection,
      });
    },
    [visualMode, selectedFile],
  );
  const [livePreviewWidth, setLivePreviewWidth] = useState(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("livePreviewWidth");
      return saved ? parseInt(saved, 10) : 440;
    }
    return 440;
  });
  const [pdfHighlightTarget, setPdfHighlightTarget] = useState<PdfHighlightTarget | null>(null);
  const [cursorPosition, setCursorPosition] = useState<{ line: number; column: number }>({
    line: 1,
    column: 1,
  });
  const [wordCount, setWordCount] = useState<LatexWordCountResult>({
    words: 0,
    characters: 0,
    lines: 0,
  });
  const [outlineContent, setOutlineContent] = useState<string>("");
  const [bibEntries, setBibEntries] = useState<BibEntry[]>([]);
  const [texLabels, setTexLabels] = useState<LabelEntry[]>([]);
  const [mainPreamble, setMainPreamble] = useState("");

  const agentSettings = useAgentSettings();
  const [agentUsageOpen, setAgentUsageOpen] = useState(false);
  const agent = useAgent({
    projectPath: daemon.projectPath,
    settings: agentSettings.settings,
    onOpenUsage: () => handleAgentUsageOpenChange(true),
  });
  const { ensureProviders } = agent;
  const [messageSearchTarget, setMessageSearchTarget] = useState<MessageSearchTarget | null>(null);
  const openMatchingMessage = async (hit: MessageSearchHit) => {
    const projectPath = daemon.projectPath;
    if (!projectPath) return;
    try {
      const thread = await agent.loadThread(hit.threadId, projectPath);
      if (!thread) return;
      if (!thread.messages.some((message) => message.id === hit.messageId)) {
        toast("That message is no longer available.", "error");
        return;
      }
      setMessageSearchTarget({ projectPath, threadId: hit.threadId, messageId: hit.messageId });
      if (compactAgents && workspaceMode === "chat") setCompactChatPane(null);
      if (compactAgents && workspaceMode === "ide") setCompactIdePane(null);
    } catch {
      toast("Couldn’t open the matching message.", "error");
    }
  };
  const [delegateRequest, setDelegateRequest] = useState<{
    parent: ThreadSummary;
    onCreated?: () => void;
  } | null>(null);
  const handleAgentUsageOpenChange = useCallback(
    (open: boolean) => {
      setAgentUsageOpen(open);
      if (open) void ensureProviders();
    },
    [ensureProviders],
  );
  const handleOpenUsageDashboard = useCallback(() => {
    usageOrigin.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setShowUsageDashboard(true);
    requestAnimationFrame(() => document.getElementById("usage-heading")?.focus());
    void ensureProviders();
  }, [ensureProviders]);

  const orchestration = useOrchestration(daemon.projectPath);
  const mergedOrchestrationThreads = useMemo(() => {
    const byId = new Map<string, ThreadSummary>();
    for (const thread of orchestration.threads) {
      byId.set(thread.id, thread);
    }
    for (const thread of agent.threads) {
      byId.set(thread.id, thread);
    }
    return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }, [agent.threads, orchestration.threads]);
  const threadCountsByProject = useMemo(() => {
    const counts: Record<string, ProjectThreadCounts> = {};
    for (const thread of mergedOrchestrationThreads) {
      if (thread.archived) continue;
      const project = counts[thread.projectPath] ?? {
        total: 0,
        running: 0,
        waiting: 0,
        providerIds: [],
      };
      project.total++;
      if (thread.status === "running") project.running++;
      if (thread.status === "waiting_input") project.waiting++;
      if (!project.providerIds.includes(thread.providerId)) {
        project.providerIds.push(thread.providerId);
      }
      counts[thread.projectPath] = project;
    }
    return counts;
  }, [mergedOrchestrationThreads]);
  const activeWorkspaceThread =
    agent.activeThread?.summary.projectPath === daemon.projectPath
      ? agent.activeThread.summary
      : null;
  const activeWorktreePath = activeWorkspaceThread?.workspacePath;
  const activeThreadBranch = activeWorkspaceThread?.workspaceBranch;
  const { loadThread } = agent;
  const { refreshPullRequest } = orchestration;
  const activeWorktreePathRef = useRef(activeWorktreePath);
  activeWorktreePathRef.current = activeWorktreePath;
  const worktreeStatusRequestIdRef = useRef(0);
  const refreshWorktreeStatus = useCallback(async () => {
    const targetDir = activeWorktreePath;
    if (!targetDir) return;
    const requestId = ++worktreeStatusRequestIdRef.current;
    const [status, log] = await Promise.all([
      invoke<GitStatus>("git_status", { dir: targetDir }),
      invoke<GitLogEntry[]>("git_log", { dir: targetDir, limit: 30 }).catch(() => []),
    ]);
    if (
      worktreeStatusRequestIdRef.current !== requestId ||
      activeWorktreePathRef.current !== targetDir
    ) {
      return;
    }
    setWorktreeGitStatus(status);
    setWorktreeGitLog(log);
  }, [activeWorktreePath]);

  useEffect(() => {
    if (
      !openingThread ||
      daemon.isOpeningProject ||
      openingThread.projectPath !== daemon.projectPath
    ) {
      return;
    }
    setOpeningThread(null);
    void loadThread(openingThread.id, openingThread.projectPath).catch((error: unknown) =>
      toast(String(error), "error"),
    );
  }, [daemon.isOpeningProject, daemon.projectPath, loadThread, openingThread, toast]);

  useEffect(() => {
    if (workspaceView !== "agents" && !(workspaceView === "history" && showThreadHistory)) return;
    let active = true;
    const updateStatus = async () => {
      if (!activeWorktreePath) return;
      try {
        const [status, log] = await Promise.all([
          invoke<GitStatus>("git_status", { dir: activeWorktreePath }),
          invoke<GitLogEntry[]>("git_log", { dir: activeWorktreePath, limit: 30 }).catch(() => []),
        ]);
        if (active) {
          setWorktreeGitStatus(status);
          setWorktreeGitLog(log);
        }
      } catch {
        if (active) {
          setWorktreeGitStatus(null);
          setWorktreeGitLog([]);
        }
      }
    };
    setWorktreeGitStatus(null);
    setWorktreeGitLog([]);
    void updateStatus();
    const timer = setInterval(() => void updateStatus(), 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [activeWorktreePath, showThreadHistory, workspaceView]);

  const projectThreads = useMemo(
    () => agent.threads.filter((thread) => !thread.archived),
    [agent.threads],
  );
  const waitingThreads = projectThreads.filter(
    (thread) => thread.status === "waiting_input",
  ).length;
  const runningThreads = projectThreads.filter((thread) => thread.status === "running").length;
  const [showThemePicker, setShowThemePicker] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [agentDraftInjection, setAgentDraftInjection] = useState<AgentDraftInjection | null>(null);
  const [pendingTerminalCommand, setPendingTerminalCommand] = useState<{
    id: number;
    command: string;
  } | null>(null);

  const [showMainFileDialog, setShowMainFileDialog] = useState(false);
  const [mainFileDetectionResult, setMainFileDetectionResult] =
    useState<MainFileDetectionResult | null>(null);
  const [showGitHubPublishDialog, setShowGitHubPublishDialog] = useState(false);
  const [ghPublishError, setGhPublishError] = useState<string | null>(null);
  const contentSaveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const splitContentSaveTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const savingVisualTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastSaveTimesRef = useRef(new Map<string, number>());
  const pendingSourceWritesRef = useRef<{ primary?: string; split?: string }>({});
  const shouldIgnoreRenameChangeRef = useRef<((path: string) => boolean) | null>(null);
  const processedFileChangeRef = useRef(daemon.lastFileChange);
  const renamePlanRef = useRef<{
    projectPath: string;
    oldPath: string;
    newPath: string;
    updates: RenameReferenceUpdate[];
  } | null>(null);
  const currentProjectRef = useRef(daemon.projectPath);
  const selectedFileRef = useRef(selectedFile);
  currentProjectRef.current = daemon.projectPath;
  selectedFileRef.current = selectedFile;
  const sourceIsDirty = useCallback(
    (path: string) => {
      const pending = pendingSourceWritesRef.current;
      return pending.primary === path || pending.split === path || path in failedSourceWrites;
    },
    [failedSourceWrites],
  );
  const rememberSaveResult = useCallback((path: string, content: string, saved: boolean) => {
    setFailedSourceWrites((previous) => {
      if (!saved) return { ...previous, [path]: content };
      if (!(path in previous)) return previous;
      const next = { ...previous };
      delete next[path];
      return next;
    });
  }, []);
  const isLocallyModified = useCallback(
    (path: string) =>
      sourceIsDirty(path) || Date.now() - (lastSaveTimesRef.current.get(path) ?? 0) < 750,
    [sourceIsDirty],
  );
  const {
    edits: attributedEdits,
    rememberFile: rememberAgentEditFile,
    markAccepted,
    markRejected,
  } = useAgentEdits(daemon.projectPath, projectThreads, daemon.readFile, isLocallyModified);
  const fileVoiceDots = useMemo(() => {
    const dots: NonNullable<React.ComponentProps<typeof FileSidebarPanel>["fileVoiceDots"]> = {};
    for (const edit of attributedEdits) {
      if (
        edit.status === "rejected" ||
        !daemon.projectPath ||
        !pathsEqual(edit.thread.projectPath, daemon.projectPath)
      )
        continue;
      const thread = projectThreads.find((item) => item.id === edit.thread.id) ?? edit.thread;
      const entries = dots[edit.filePath] ?? [];
      const label =
        agent.providers.find((provider) => provider.id === thread.providerId)?.name ?? thread.title;
      if (!entries.some((entry) => entry.provider === thread.providerId)) {
        entries.push({ provider: thread.providerId, label, pulse: thread.status === "running" });
      }
      dots[edit.filePath] = entries;
    }
    return dots;
  }, [agent.providers, attributedEdits, daemon.projectPath, projectThreads]);
  const fileVoiceByPath = useMemo(() => {
    const map: Record<string, AgentProviderId> = {};
    for (const [path, entries] of Object.entries(fileVoiceDots)) {
      const first = entries.find((entry) => entry.provider !== "you");
      if (!first || first.provider === "you") continue;
      map[path] = first.provider;
      if (daemon.projectPath) {
        const rel = projectRelativePath(daemon.projectPath, path);
        if (rel) map[rel] = first.provider;
      }
    }
    return map;
  }, [daemon.projectPath, fileVoiceDots]);
  const keepAttributedEdit = useCallback(
    (edit: AttributedEdit) => markAccepted(edit.id),
    [markAccepted],
  );
  const [isLoadingFile, setIsLoadingFile] = useState(false);
  const gitDiffRequestIdRef = useRef(0);
  const splitLoadRequestIdRef = useRef(0);
  const editorWorkspaceRef = useRef<HTMLDivElement | null>(null);

  // RAF-based resize refs for 60fps performance
  const sidebarWidthRef = useRef(sidebarWidth);
  const rightPanelWidthRef = useRef(rightPanelWidth);
  const livePreviewWidthRef = useRef(livePreviewWidth);
  const rafIdRef = useRef<number | null>(null);
  const resizeRef = useRef<{
    panel: "sidebar" | "right" | "preview";
    startX: number;
    startWidth: number;
    latestX: number;
  } | null>(null);
  const previewPaneRef = useRef<HTMLDivElement>(null);
  const previewPanelRef = useRef<HTMLDivElement>(null);
  const [mountedPdfProject, setMountedPdfProject] = useState<string | null>(null);

  const gitStatus = daemon.gitStatus;

  // LaTeX settings and editor settings
  const latexSettings = useLatexSettings();
  const previewProposal = useCallback(
    async (
      dir: string,
      threadId: string,
      checkpointId: string,
      baselineId = checkpointId.replace(/-after$/, "-before"),
    ) => {
      const closing = closeProposal();
      const request = ++proposalRequest.current;
      await closing;
      if (proposalRequest.current !== request) return;
      const mainFile = latexSettings.settings.mainFile;
      if (!mainFile) {
        toast("Select a main file to preview this proposal", "error");
        return;
      }
      proposalThread.current = threadId;
      setProposalBuilding(true);
      setShowChatPdf(true);
      setCompactChatPane("pdf");
      setShowLivePreview(true);
      try {
        const build = await invoke<ProposalBuild>("proposal_preview_build", {
          dir,
          threadId,
          checkpointId,
          baselineId,
          mainFile: projectRelativePath(daemon.projectPath ?? dir, mainFile) ?? mainFile,
        });
        if (proposalRequest.current !== request) return;
        setProposal({ ...build, data: new Uint8Array(build.data), baselineId });
        setProposalView("proposed");
      } catch (error) {
        if (proposalRequest.current === request) {
          proposalThread.current = null;
          toast(String(error), "error");
        }
      } finally {
        if (proposalRequest.current === request) setProposalBuilding(false);
      }
    },
    [closeProposal, daemon.projectPath, latexSettings.settings.mainFile, toast],
  );
  const reviseProposal = useCallback(
    async (feedback: string) => {
      if (!proposal || !daemon.projectPath || proposalAction || !feedback.trim()) return;
      const generation = proposalRequest.current;
      const { checkout, threadId } = proposal.provenance;
      const request = { projectPath: daemon.projectPath, threadId, messageId: crypto.randomUUID() };
      setProposalAction("revising");

      const finish = (receipt: ProposalRevisionReceipt) => {
        if (proposalRequest.current !== generation) return;
        if (receipt.messageId !== request.messageId) return;
        try {
          const checkpoint = proposalRevisionCheckpoint(request, receipt);
          if (!checkpoint) return;
          void previewProposal(checkout, threadId, checkpoint, proposal.baselineId);
        } catch (error) {
          toast(String(error), "error");
        } finally {
          revisionListener.current?.();
          revisionListener.current = null;
          setProposalAction(null);
        }
      };

      try {
        const unlisten = await listen<ProposalRevisionReceipt>(
          "agent-review-turn-completed",
          (event) => finish(event.payload),
        );
        if (proposalRequest.current !== generation) {
          unlisten();
          return;
        }
        revisionListener.current = unlisten;
        await agent.dispatchMessageToThread(
          threadId,
          `Revise the PDF proposal in this folder based on the following feedback. Update the source files and leave them here for review.\n\n${feedback}`,
          [],
          {
            reviewMessageId: request.messageId,
            displayText: feedback,
            displayLabel: "Proposal feedback",
            queue: {
              id: request.messageId,
              workspace: checkout,
              providerId: proposal.provenance.providerId,
              model: proposal.provenance.model,
              reasoningEffort: proposal.provenance.reasoningEffort,
            },
          },
        );
        if (proposalRequest.current !== generation) return;
        const receipt = await invoke<ProposalRevisionReceipt | null>(
          "agent_review_receipt",
          request,
        );
        if (receipt) finish(receipt);
      } catch (error) {
        if (proposalRequest.current === generation) {
          revisionListener.current?.();
          revisionListener.current = null;
          setProposalAction(null);
          toast(String(error), "error");
        }
      }
    },
    [
      agent.dispatchMessageToThread,
      daemon.projectPath,
      previewProposal,
      proposal,
      proposalAction,
      toast,
    ],
  );

  const texFiles = useMemo(() => findTexFiles(daemon.files), [daemon.files]);

  // Auto-detect main file when project opens
  useEffect(() => {
    if (
      daemon.files.length > 0 &&
      !texFiles.some(
        (path) =>
          latexSettings.settings.mainFile && pathsEqual(path, latexSettings.settings.mainFile),
      )
    ) {
      const mainFile = findMainTexFile(daemon.files);
      if (mainFile !== latexSettings.settings.mainFile) {
        latexSettings.setMainFile(mainFile);
      }
    }
  }, [daemon.files, latexSettings.settings.mainFile, latexSettings, texFiles]);

  const [chatScorePreference, setChatScorePreference] = useState<boolean | null>(null);
  const [chatScoreHeight, setChatScoreHeight] = useState(SCORE_DOCK_DEFAULT_HEIGHT);
  const [chatScoreDock, setChatScoreDock] = useState<HTMLDivElement | null>(null);
  const chatScoreVisible = chatScorePreference ?? !compactAgents;
  const maxChatScoreHeight = Math.max(
    SCORE_DOCK_MIN_HEIGHT,
    Math.min(SCORE_DOCK_MAX_HEIGHT, Math.floor(windowHeight * 0.42)),
  );
  const chatScoreButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const visible = sessionStorage.getItem("chat-score-visible");
    const height = Number(sessionStorage.getItem("chat-score-height"));
    if (visible !== null) setChatScorePreference(visible === "true");
    if (height >= SCORE_DOCK_MIN_HEIGHT && height <= SCORE_DOCK_MAX_HEIGHT)
      setChatScoreHeight(height);
  }, []);
  const toggleChatScore = useCallback(() => {
    const next = !chatScoreVisible;
    if (!next && chatScoreDock?.parentElement?.contains(document.activeElement))
      chatScoreButton.current?.focus();
    setChatScorePreference(next);
    sessionStorage.setItem("chat-score-visible", String(next));
  }, [chatScoreDock, chatScoreVisible]);
  const resizeChatScore = useCallback((height: number) => {
    setChatScoreHeight(height);
    sessionStorage.setItem("chat-score-height", String(height));
  }, []);
  const turnBuilds = useTurnBuilds(daemon.projectPath, latexSettings.settings.mainFile);
  const score = useScore(
    daemon.projectPath,
    agent.threads,
    !showHomeWorkspace &&
      !showUsageDashboard &&
      ((workspaceView === "write" && !buildActivityCollapsed && buildActivityTab === "score") ||
        (workspaceMode === "chat" && workspaceView !== "history" && chatScoreVisible)),
    turnBuilds,
  );

  const liveEnabled =
    latexSettings.settings.livePreviewByMode?.[workspaceMode] ?? workspaceMode === "chat";
  const latexCompiler = useLatexCompiler({
    settings: latexSettings.settings,
    projectPath: daemon.projectPath,
    liveEnabled,
    onCompileStart: (mainFile) => score.recordUser("compile", mainFile),
  });
  const staleAgentEdits = latexCompiler.displayedArtifact
    ? attributedEdits.filter(
        (edit) =>
          daemon.projectPath &&
          pathsEqual(edit.thread.projectPath, daemon.projectPath) &&
          edit.status !== "rejected" &&
          edit.observedAt > (latexCompiler.displayedArtifact?.startedAt ?? 0),
      ).length
    : 0;

  // Check if any LaTeX compiler is available
  const hasAnyCompiler =
    latexCompiler.compilersStatus &&
    (latexCompiler.compilersStatus.pdflatex.available ||
      latexCompiler.compilersStatus.xelatex.available ||
      latexCompiler.compilersStatus.lualatex.available ||
      latexCompiler.compilersStatus.latexmk.available ||
      latexCompiler.compilersStatus.tectonic.available);

  const scheduleAutoCompile = latexCompiler.scheduleAutoCompile;
  const markSourceEdited = latexCompiler.markSourceEdited;
  useEffect(() => {
    const mainFile = latexSettings.settings.mainFile;
    if (liveEnabled && daemon.projectPath && mainFile && hasAnyCompiler) {
      scheduleAutoCompile({ directory: daemon.projectPath, mainFile });
    }
  }, [
    daemon.projectPath,
    hasAnyCompiler,
    latexSettings.settings.mainFile,
    liveEnabled,
    scheduleAutoCompile,
  ]);

  const undoAttributedEdit = useCallback(
    async (edit: AttributedEdit) => {
      const projectPath = daemon.projectPath;
      if (
        edit.status !== "pending" ||
        !projectPath ||
        !pathsEqual(edit.thread.projectPath, projectPath)
      )
        return;
      if (sourceIsDirty(edit.filePath)) {
        toast("Save your current changes before undoing this edit.", "error");
        return;
      }
      try {
        await daemon.writeFileIfUnchanged(edit.filePath, edit.after, edit.before);
        if (currentProjectRef.current !== projectPath) return;
        lastSaveTimesRef.current.set(edit.filePath, Date.now());
        markRejected(edit.id);
        rememberAgentEditFile(edit.filePath, edit.before, projectPath);
        if (selectedFileRef.current === edit.filePath) {
          setFileContent((current) => (current === edit.after ? edit.before : current));
        }
        setSplitPane((current) =>
          current?.selectedFile === edit.filePath && current.content === edit.after
            ? { ...current, content: edit.before }
            : current,
        );
        if (isLatexBuildInput(edit.filePath)) {
          const editedAt = markSourceEdited();
          if (hasAnyCompiler && latexSettings.settings.mainFile) {
            scheduleAutoCompile({
              directory: projectPath,
              mainFile: latexSettings.settings.mainFile,
              editedAt,
            });
          }
        }
      } catch (error) {
        toast(String(error), "error");
      }
    },
    [
      daemon.projectPath,
      daemon.writeFileIfUnchanged,
      hasAnyCompiler,
      markSourceEdited,
      scheduleAutoCompile,
      latexSettings.settings.mainFile,
      markRejected,
      rememberAgentEditFile,
      sourceIsDirty,
      toast,
    ],
  );

  const threePaneAgentWidth = Math.min(Math.max(rightPanelWidth, 330), 360);
  const threePanePdfWidth = Math.min(livePreviewWidth, 420);
  const workspaceWidth = windowWidth - WORKSPACE_INSET - SIDEBAR_GAP;
  // Keep room for the source and PDF when reopening a wide sidebar on a smaller display.
  const maxSidebarWidth = Math.max(
    MIN_PANEL_WIDTH,
    Math.min(
      MAX_SIDEBAR_WIDTH,
      workspaceWidth - SIDEBAR_SPLITTER_WIDTH - MIN_WRITE_PANE_WIDTH - MIN_PDF_WIDTH,
    ),
  );
  const expandedSidebarWidth = Math.min(sidebarWidth, maxSidebarWidth);
  const sidebarFootprint = showSidebar
    ? expandedSidebarWidth + SIDEBAR_SPLITTER_WIDTH
    : MINIMIZED_SIDEBAR_WIDTH;
  const threePaneChromeBudget = sidebarFootprint + 8 + 48;
  const writeRowWidth = workspaceWidth - sidebarFootprint;
  const canFitThreePanes =
    windowWidth >=
    threePaneChromeBudget + MIN_SOURCE_WIDTH + threePaneAgentWidth + threePanePdfWidth;
  const chatPreviewRowWidth = workspaceWidth - (showChatThreads ? 230 + 8 : 0);
  const maxPreviewWidth =
    workspaceMode === "chat"
      ? Math.floor(chatPreviewRowWidth * (compactAgents ? 0.42 : 0.55))
      : Math.max(
          0,
          Math.min(
            Math.floor(writeRowWidth * 0.55),
            showRightPanel
              ? Math.min(
                  420,
                  windowWidth - threePaneChromeBudget - MIN_SOURCE_WIDTH - threePaneAgentWidth,
                )
              : writeRowWidth - MIN_WRITE_PANE_WIDTH,
          ),
        );
  const minPreviewWidth = Math.min(MIN_PDF_WIDTH, maxPreviewWidth);
  const showLivePreviewEffective = showLivePreview && (!showRightPanel || canFitThreePanes);
  useEffect(() => {
    if (daemon.projectPath && (workspaceMode === "chat" ? showChatPdf : showLivePreviewEffective)) {
      setMountedPdfProject(daemon.projectPath);
    }
  }, [daemon.projectPath, showChatPdf, showLivePreviewEffective, workspaceMode]);
  const maxDockedWidth = Math.max(0, writeRowWidth - MIN_WRITE_PANE_WIDTH - 16);
  const effectiveResizeRightWidth = showLivePreviewEffective
    ? threePaneAgentWidth
    : Math.min(Math.max(rightPanelWidth, 380), maxDockedWidth);
  const openPdfPreview = useCallback(() => {
    if (showRightPanel && !canFitThreePanes) {
      setShowRightPanel(false);
    }
    setShowLivePreview(true);
  }, [canFitThreePanes, showRightPanel]);
  const togglePdfPreview = useCallback(() => {
    if (showLivePreviewEffective) {
      void closeProposal();
      setShowLivePreview(false);
    } else {
      openPdfPreview();
    }
  }, [closeProposal, openPdfPreview, showLivePreviewEffective]);
  const openDockedAgentPanel = useCallback(() => {
    setShowRightPanel(true);
    if (windowWidth < 1600) {
      setShowLivePreview(false);
    }
  }, [windowWidth]);

  const executeLocalCompile = useCallback(
    async (mainFile: string) => {
      if (!daemon.projectPath) return;
      if (!hasAnyCompiler && latexCompiler.compilersStatus) {
        toast("No LaTeX compiler detected. Install TinyTeX, Tectonic, or TeX Live below.", "error");
        return;
      }
      openPdfPreview();
      const res = await latexCompiler.compile({
        directory: daemon.projectPath,
        mainFile,
      });
      if (res && !res.cancelled) {
        if (res.success) {
          toast(`Compiled ${mainFile} in ${(res.duration_ms / 1000).toFixed(1)}s`, "success");
        } else if (res.errors.length > 0) {
          toast(`Compilation failed with ${res.errors.length} error(s)`, "error");
        } else if (res.error) {
          toast(res.error, "error");
        }
      }
    },
    [daemon.projectPath, hasAnyCompiler, latexCompiler, openPdfPreview, toast],
  );

  // Handle compile with main file detection
  const handleCompileWithDetection = useCallback(async () => {
    if (!daemon.projectPath) return;

    if (latexSettings.settings.mainFile) {
      await executeLocalCompile(latexSettings.settings.mainFile);
      return;
    }

    const result = await latexSettings.detectMainFile(daemon.projectPath);
    if (!result) {
      toast("Failed to detect main file", "error");
      return;
    }

    if (result.main_file && !result.needs_user_input) {
      await executeLocalCompile(result.main_file);
      return;
    }

    if (result.needs_user_input && result.tex_files.length > 0) {
      setMainFileDetectionResult(result);
      setShowMainFileDialog(true);
      return;
    }

    toast("No .tex files found in the project", "error");
  }, [daemon.projectPath, executeLocalCompile, latexSettings, toast]);

  const acceptProposal = useCallback(async () => {
    if (!proposal || proposalAction) return;
    if (
      Object.values(pendingSourceWritesRef.current).some(Boolean) ||
      Object.keys(failedSourceWrites).length > 0
    ) {
      toast("Wait for project saves to finish before applying changes", "error");
      return;
    }
    const generation = proposalRequest.current;
    setProposalAction("accepting");
    try {
      await invoke("proposal_preview_accept", {
        threadId: proposal.provenance.threadId,
        previewId: proposal.previewId,
      });
      if (proposalRequest.current !== generation) return;
      await closeProposal();
      toast("Proposal applied to the main project", "success");
      void daemon.refreshFiles();
      void daemon.refreshGitStatus();
      void handleCompileWithDetection();
    } catch (error) {
      if (proposalRequest.current === generation) {
        setProposalAction(null);
        toast(String(error), "error");
      }
    }
  }, [
    closeProposal,
    daemon.refreshFiles,
    daemon.refreshGitStatus,
    failedSourceWrites,
    handleCompileWithDetection,
    proposal,
    proposalAction,
    toast,
  ]);

  // Handle main file selection from dialog
  const handleMainFileSelect = useCallback(
    (mainFile: string) => {
      latexSettings.setMainFile(mainFile);
      setShowMainFileDialog(false);
      setMainFileDetectionResult(null);
      void executeLocalCompile(mainFile);
    },
    [executeLocalCompile, latexSettings],
  );

  const handleMainFileDialogCancel = useCallback(() => {
    setShowMainFileDialog(false);
    setMainFileDetectionResult(null);
  }, []);

  const handleToggleRightPanel = useCallback(() => {
    if (workspaceMode === "chat") {
      setShowChatThreads((visible) => !visible);
    } else if (showRightPanel) {
      setShowRightPanel(false);
    } else {
      openDockedAgentPanel();
    }
  }, [openDockedAgentPanel, showRightPanel, workspaceMode]);

  useEffect(() => {
    if (!daemon.projectPath) return;
    try {
      const saved = localStorage.getItem(`sidebar:${daemon.projectPath}`);
      const value: unknown = saved ? JSON.parse(saved) : null;
      if (
        value &&
        typeof value === "object" &&
        "width" in value &&
        "visible" in value &&
        typeof value.width === "number" &&
        Number.isFinite(value.width) &&
        typeof value.visible === "boolean"
      ) {
        setSidebarWidth(Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_PANEL_WIDTH, value.width)));
        setShowSidebar(value.visible);
      } else {
        setSidebarWidth(280);
        setShowSidebar(true);
      }
    } catch {
      setSidebarWidth(280);
      setShowSidebar(true);
    }
  }, [daemon.projectPath]);

  const saveSidebar = useCallback(
    (visible: boolean, width: number) => {
      if (!daemon.projectPath) return;
      try {
        localStorage.setItem(`sidebar:${daemon.projectPath}`, JSON.stringify({ visible, width }));
      } catch {
        // Storage may be unavailable; the current session still works.
      }
    },
    [daemon.projectPath],
  );
  const toggleSidebar = useCallback(() => {
    const next = !showSidebar;
    setShowSidebar(next);
    saveSidebar(next, sidebarWidth);
  }, [saveSidebar, showSidebar, sidebarWidth]);

  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const lastHandledSearchFocus = useRef(0);
  const focusProjectSearch = useCallback(() => {
    setWorkspaceView("write");
    setShowSidebar(true);
    setSearchFocusRequest((value) => value + 1);
  }, []);

  useEffect(() => {
    const openSearch = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === "f" &&
        daemon.projectPath
      ) {
        event.preventDefault();
        focusProjectSearch();
      }
    };
    window.addEventListener("keydown", openSearch);
    return () => window.removeEventListener("keydown", openSearch);
  }, [daemon.projectPath, focusProjectSearch]);

  useEffect(() => {
    localStorage.setItem("rightPanelWidth", String(rightPanelWidth));
  }, [rightPanelWidth]);

  useEffect(() => {
    localStorage.setItem("livePreviewWidth", String(livePreviewWidth));
  }, [livePreviewWidth]);

  useEffect(() => {
    if (pendingGoToLine) {
      const timer = setTimeout(() => setPendingGoToLine(0), 3000);
      return () => clearTimeout(timer);
    }
  }, [pendingGoToLine, setPendingGoToLine]);

  useEffect(() => {
    setOpenTabs([]);
    setSelectedFile(undefined);
    setFileContent("");
    setBinaryPreviewUrl(null);
    setSplitPane(null);
    setEditorViewMode("file");
    setShowThreadHistory(false);
    setFailedSourceWrites({});
    setRecentRenames([]);
    const timers = [contentSaveTimeoutRef, splitContentSaveTimeoutRef, savingVisualTimeoutRef];
    for (const timer of timers) {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    }
    pendingSourceWritesRef.current = {};
    lastSaveTimesRef.current.clear();
    setIsSaving(false);
    if (!daemon.projectPath) {
      setShowLivePreview(false);
      setBibEntries([]);
      setTexLabels([]);
    }
  }, [daemon.projectPath]);

  useEffect(() => {
    void daemon.projectPath;
    setTerminalMounted(false);
    setBuildActivityTab("score");
    setBuildActivityCollapsed(true);
  }, [daemon.projectPath]);

  useEffect(() => {
    return () => {
      if (splitContentSaveTimeoutRef.current) {
        clearTimeout(splitContentSaveTimeoutRef.current);
        splitContentSaveTimeoutRef.current = null;
      }
    };
  }, []);

  // Index BibTeX keys and TeX labels across the project for Monaco autocomplete
  const daemonReadFile = daemon.readFile;
  useEffect(() => {
    if (!daemon.projectPath || daemon.files.length === 0) {
      setBibEntries([]);
      setTexLabels([]);
      return;
    }
    let cancelled = false;
    const projectRoot = daemon.projectPath;
    const bibPaths = collectRelativeFilesByExt(daemon.files, projectRoot, /\.bib$/i);
    const texPaths = collectRelativeFilesByExt(daemon.files, projectRoot, /\.tex$/i);

    (async () => {
      const [bibContents, texContents] = await Promise.all([
        Promise.all(
          bibPaths.map(async (p) => ({
            file: p,
            content: await daemonReadFile(p).catch(() => null),
          })),
        ),
        Promise.all(
          texPaths.map(async (p) => ({
            file: p,
            content: await daemonReadFile(p).catch(() => null),
          })),
        ),
      ]);
      if (cancelled) return;

      const parsedBibs: BibEntry[] = [];
      for (const item of bibContents) {
        if (item.content === null) continue;
        rememberAgentEditFile(item.file, item.content, projectRoot, true);
        parsedBibs.push(...parseBibTeXEntries(item.content, item.file));
      }
      const parsedLabels: LabelEntry[] = [];
      for (const item of texContents) {
        if (item.content === null) continue;
        rememberAgentEditFile(item.file, item.content, projectRoot, true);
        parsedLabels.push(...parseLatexLabels(item.content, item.file));
      }
      setBibEntries(parsedBibs);
      setTexLabels(parsedLabels);
    })();

    return () => {
      cancelled = true;
    };
  }, [daemon.projectPath, daemon.files, daemonReadFile, rememberAgentEditFile]);

  useEffect(() => {
    const main = latexSettings.settings.mainFile;
    if (!main || !daemon.projectPath) {
      setMainPreamble("");
      return;
    }
    if (
      selectedFile &&
      pathsEqual(
        projectRelativePath(daemon.projectPath, selectedFile) ?? selectedFile,
        projectRelativePath(daemon.projectPath, main) ?? main,
      )
    ) {
      setMainPreamble(fileContent);
      return;
    }
    let cancelled = false;
    void daemonReadFile(main)
      .then((content) => {
        if (!cancelled) setMainPreamble(content ?? "");
      })
      .catch(() => {
        if (!cancelled) setMainPreamble("");
      });
    return () => {
      cancelled = true;
    };
  }, [
    daemon.projectPath,
    daemonReadFile,
    latexSettings.settings.mainFile,
    selectedFile,
    fileContent,
  ]);

  // Debounced body word count & outline source for active TeX file
  useEffect(() => {
    if (!selectedFile || !/\.tex$/i.test(selectedFile)) {
      setWordCount({ words: 0, characters: 0, lines: 0 });
      setOutlineContent("");
      return;
    }
    const timer = setTimeout(() => {
      setWordCount(countLatexWords(fileContent));
      setOutlineContent(fileContent);
    }, 250);
    return () => clearTimeout(timer);
  }, [fileContent, selectedFile]);

  const applyResize = useCallback(() => {
    rafIdRef.current = null;
    const drag = resizeRef.current;
    if (!drag) return;
    const delta = drag.latestX - drag.startX;
    if (drag.panel === "sidebar") {
      sidebarWidthRef.current = Math.min(
        maxSidebarWidth,
        Math.max(MIN_PANEL_WIDTH, drag.startWidth + delta),
      );
      document.documentElement.style.setProperty("--sidebar-width", `${sidebarWidthRef.current}px`);
    } else if (drag.panel === "right") {
      rightPanelWidthRef.current = Math.min(
        showLivePreviewEffective ? 360 : maxDockedWidth,
        Math.max(
          showLivePreviewEffective ? 330 : Math.min(380, maxDockedWidth),
          drag.startWidth - delta,
        ),
      );
      document.documentElement.style.setProperty(
        "--right-panel-width",
        `${rightPanelWidthRef.current}px`,
      );
    } else {
      const width = Math.min(maxPreviewWidth, Math.max(minPreviewWidth, drag.startWidth - delta));
      if (width === livePreviewWidthRef.current) return;
      livePreviewWidthRef.current = width;
      const paneStyle = previewPaneRef.current?.style;
      paneStyle?.setProperty("--preview-drag-width", `${width}px`);
      paneStyle?.setProperty("--preview-drag-scale", String((width - 2) / (drag.startWidth - 2)));
    }
  }, [showLivePreviewEffective, maxDockedWidth, maxPreviewWidth, minPreviewWidth, maxSidebarWidth]);

  const startResize = useCallback(
    (panel: "sidebar" | "right" | "preview", event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      const previewPanel = panel === "preview" ? previewPanelRef.current : null;
      const actualPreviewWidth = previewPanel?.getBoundingClientRect().width ?? livePreviewWidth;
      const startWidth =
        panel === "sidebar"
          ? expandedSidebarWidth
          : panel === "right"
            ? effectiveResizeRightWidth
            : actualPreviewWidth;
      sidebarWidthRef.current = expandedSidebarWidth;
      rightPanelWidthRef.current = effectiveResizeRightWidth;
      livePreviewWidthRef.current = actualPreviewWidth;
      resizeRef.current = { panel, startX: event.clientX, latestX: event.clientX, startWidth };
      document.documentElement.style.setProperty("--sidebar-width", `${expandedSidebarWidth}px`);
      document.documentElement.style.setProperty(
        "--right-panel-width",
        `${effectiveResizeRightWidth}px`,
      );
      if (previewPanel) {
        const paneStyle = previewPaneRef.current?.style;
        paneStyle?.setProperty("--preview-drag-width", `${actualPreviewWidth}px`);
        paneStyle?.setProperty("--preview-drag-scale", "1");
        paneStyle?.setProperty("--preview-original-width", `${previewPanel.clientWidth}px`);
      }
      setResizing(panel);
    },
    [expandedSidebarWidth, effectiveResizeRightWidth, livePreviewWidth],
  );

  const handleResizeDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!resizeRef.current) return;
      resizeRef.current.latestX = event.clientX;
      if (rafIdRef.current === null) rafIdRef.current = requestAnimationFrame(applyResize);
    },
    [applyResize],
  );

  const endResize = useCallback(() => {
    const drag = resizeRef.current;
    if (!drag) return;
    if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
    applyResize();
    resizeRef.current = null;
    if (drag.panel === "sidebar") {
      setSidebarWidth(sidebarWidthRef.current);
      saveSidebar(showSidebar, sidebarWidthRef.current);
    } else if (drag.panel === "right") setRightPanelWidth(rightPanelWidthRef.current);
    else setLivePreviewWidth(livePreviewWidthRef.current);
    setResizing(null);
  }, [applyResize, saveSidebar, showSidebar]);

  useEffect(
    () => () => {
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      for (const name of ["--sidebar-width", "--right-panel-width"])
        document.documentElement.style.removeProperty(name);
    },
    [],
  );

  const getFileType = useCallback((path: string): "text" | "image" | "pdf" => {
    const ext = path.split(".").pop()?.toLowerCase() || "";
    if (["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) {
      return "image";
    }
    if (ext === "pdf") {
      return "pdf";
    }
    return "text";
  }, []);

  const getFileLanguage = useCallback((path: string): string => {
    const ext = path.split(".").pop()?.toLowerCase() || "";
    const languageMap: Record<string, string> = {
      tex: "latex",
      sty: "latex",
      cls: "latex",
      bib: "bibtex",
      js: "javascript",
      jsx: "javascript",
      ts: "typescript",
      tsx: "typescript",
      py: "python",
      md: "markdown",
      json: "json",
      css: "css",
      scss: "scss",
      less: "less",
      html: "html",
      htm: "html",
      xml: "xml",
      yaml: "yaml",
      yml: "yaml",
      sh: "shell",
      bash: "shell",
      zsh: "shell",
      c: "c",
      cpp: "cpp",
      h: "c",
      hpp: "cpp",
      java: "java",
      rs: "rust",
      go: "go",
      rb: "ruby",
      php: "php",
      sql: "sql",
      r: "r",
      lua: "lua",
      swift: "swift",
      kt: "kotlin",
      scala: "scala",
      toml: "toml",
      ini: "ini",
      conf: "ini",
      dockerfile: "dockerfile",
      makefile: "makefile",
    };
    return languageMap[ext] || "plaintext";
  }, []);

  const filesByBasename = useMemo(
    () => buildBasenameIndex(daemon.files as TreeNode[]),
    [daemon.files],
  );

  const resolveSelectablePath = useCallback(
    (candidatePath: string): string => {
      const normalized = candidatePath.replace(/\\/g, "/");
      if (normalized.includes("/")) {
        return normalized;
      }

      const matches = filesByBasename.get(normalized) ?? [];
      if (matches.length === 0) {
        return normalized;
      }

      if (matches.length > 1) {
        const preferred = matches[0];
        if (preferred) {
          toast(`Multiple files named "${normalized}" found. Opening "${preferred}".`, "error");
          return preferred;
        }
      }

      return matches[0] ?? normalized;
    },
    [filesByBasename, toast],
  );

  const handleFileSelect = useCallback(
    async (path: string) => {
      const resolvedPath = resolveSelectablePath(path);
      setEditorViewMode("file");
      setGitDiffPreview(null);
      const fileType = getFileType(resolvedPath);

      setOpenTabs((prev) => {
        if (prev.includes(resolvedPath)) return prev;
        return [...prev, resolvedPath];
      });
      selectedFileRef.current = resolvedPath;
      setSelectedFile(resolvedPath);
      setBinaryPreviewUrl(null);

      if (fileType === "text") {
        setIsLoadingFile(true);
        try {
          const content = await daemon.readFile(resolvedPath);
          if (
            currentProjectRef.current !== daemon.projectPath ||
            selectedFileRef.current !== resolvedPath
          )
            return;
          if (content !== null) rememberAgentEditFile(resolvedPath, content, daemon.projectPath);
          setFileContent(failedSourceWrites[resolvedPath] ?? content ?? "");
        } catch (err) {
          const errorStr = String(err);

          // Handle file not found - remove from tabs and notify user
          if (errorStr.includes("FILE_NOT_FOUND")) {
            const fileName = pathSync.basename(resolvedPath);
            toast(`File "${fileName}" no longer exists and has been removed from tabs`, "error");

            // Remove the file from open tabs
            setOpenTabs((prev) => {
              const newTabs = prev.filter((p) => p !== resolvedPath);

              // Switch to another tab if available
              if (newTabs.length > 0) {
                const nextFile = newTabs[0];
                if (nextFile) {
                  // Recursively try to open the next file
                  setTimeout(() => handleFileSelect(nextFile), 0);
                }
              } else {
                // No more tabs, clear selection
                setSelectedFile(undefined);
                setFileContent("");
              }

              return newTabs;
            });
          } else {
            console.error("Failed to read file:", err);
            toast(`Failed to read file: ${err}`, "error");
            setFileContent("");
          }
        } finally {
          setIsLoadingFile(false);
        }
      } else {
        const fullPath = daemon.projectPath
          ? pathSync.join(daemon.projectPath, resolvedPath)
          : resolvedPath;
        setBinaryPreviewUrl(convertFileSrc(fullPath, "project-asset"));
        setFileContent("");
      }
    },
    [daemon, failedSourceWrites, getFileType, rememberAgentEditFile, resolveSelectablePath, toast],
  );

  // Open the main .tex file once per project, when the project opens with nothing selected.
  // The project-change effect above clears tabs, so state read in the same pass is stale.
  const autoOpenedMainFileProjectRef = useRef<string | null>(null);
  const mainFileSeenProjectRef = useRef<string | null>(null);
  useEffect(() => {
    const projectPath = daemon.projectPath;
    const projectJustChanged = mainFileSeenProjectRef.current !== projectPath;
    mainFileSeenProjectRef.current = projectPath;
    const mainFile = latexSettings.settings.mainFile;
    if (!projectPath || autoOpenedMainFileProjectRef.current === projectPath) return;
    if (!mainFile || !texFiles.some((path) => pathsEqual(path, mainFile))) return;
    autoOpenedMainFileProjectRef.current = projectPath;
    if (!projectJustChanged && (selectedFileRef.current || openTabs.length > 0)) return;
    void handleFileSelect(mainFile);
  }, [
    daemon.projectPath,
    handleFileSelect,
    latexSettings.settings.mainFile,
    openTabs.length,
    texFiles,
  ]);

  const runInverseSynctex = useCallback(
    async (pdfPath: string, page: number, x: number, y: number, addComment = false) => {
      if (!daemon.projectPath) return;
      const artifact = addComment ? latexCompiler.getDisplayedArtifact() : null;
      const live = isLiveEngineArtifact({ path: pdfPath });
      const waitMessage = live
        ? "Wait for the live preview to catch up before adding a PDF comment."
        : "Wait for the current full build before adding a PDF comment.";
      if (
        addComment &&
        (!artifact || artifact.path !== pdfPath || !latexCompiler.canCommentOnArtifact(artifact))
      ) {
        toast(waitMessage, "info");
        return;
      }
      try {
        // The live engine streams SyncTeX with its pages and answers clicks itself.
        const result = live
          ? await invoke<SynctexResult>("latex_live_engine_synctex_edit", { page, x, y })
          : await invoke<SynctexResult>("latex_synctex_edit", {
              pdfPath,
              page,
              x,
              y,
              requireCurrent: addComment,
            });

        const normalize = (p: string) =>
          p
            .replace(/\\/g, "/")
            .replace(/\/\.\//g, "/")
            .replace(/\/+/g, "/");

        const normalFile = normalize(result.file);
        const projectPrefix = `${normalize(daemon.projectPath).replace(/\/$/, "")}/`;
        const resolvedFile = normalFile.startsWith(projectPrefix)
          ? normalFile.slice(projectPrefix.length)
          : normalFile;

        if (addComment && commentRegistry) {
          const relative = projectRelativePath(daemon.projectPath, resolvedFile);
          if (!relative || !isCommentSource(relative))
            throw new Error("SyncTeX source is not a supported project source file");
          // The live engine typesets saved text plus in-flight saves; once those
          // land, the file on disk is what it showed.
          if (
            !artifact ||
            !latexCompiler.canCommentOnArtifact(artifact) ||
            sourceIsDirty(relative)
          ) {
            toast(waitMessage, "info");
            return;
          }
          const text = live
            ? await daemon.readFile(relative).catch(() => null)
            : result.source_text;
          const line = text?.split("\n")[result.line - 1];
          if (!text || !line) {
            toast("No source text at this PDF position.", "error");
            return;
          }
          const range = {
            startLine: result.line,
            startCol: 1,
            endLine: result.line,
            endCol: line.length + 1,
          };
          setCommentBody("");
          setCommentDraft({ file: relative, text, range });
        }
        if (!addComment) {
          await handleFileSelect(resolvedFile);
          setPendingGoToLine(result.line);
        }
      } catch (err) {
        console.error("SyncTeX lookup failed:", err);
        toast(
          addComment
            ? "Could not verify the source for this PDF comment. Recompile and try again."
            : "Could not find a source location for this PDF position.",
          "error",
        );
      }
    },
    [
      daemon.projectPath,
      daemon.readFile,
      commentRegistry,
      handleFileSelect,
      latexCompiler.canCommentOnArtifact,
      latexCompiler.getDisplayedArtifact,
      sourceIsDirty,
      toast,
      setPendingGoToLine,
    ],
  );

  const handleSynctexClick = useCallback(
    (page: number, x: number, y: number) => {
      if (!daemon.projectPath || !selectedFile) return;
      const pdfPath = pathSync.join(daemon.projectPath, selectedFile);
      void runInverseSynctex(pdfPath, page, x, y);
    },
    [daemon.projectPath, runInverseSynctex, selectedFile],
  );

  const handleSplitSynctexClick = useCallback(
    (page: number, x: number, y: number) => {
      if (!daemon.projectPath || !splitPane?.selectedFile) return;
      const pdfPath = pathSync.join(daemon.projectPath, splitPane.selectedFile);
      void runInverseSynctex(pdfPath, page, x, y);
    },
    [daemon.projectPath, runInverseSynctex, splitPane?.selectedFile],
  );

  const handleLivePreviewSynctexClick = useCallback(
    (pdfPath: string, page: number, x: number, y: number, addComment: boolean) => {
      void runInverseSynctex(pdfPath, page, x, y, addComment);
    },
    [runInverseSynctex],
  );

  const markerArtifact = latexCompiler.displayedArtifact;
  const markersCurrent = !!markerArtifact && latexCompiler.canCommentOnArtifact(markerArtifact);
  // Only data that affects marker placement: status changes and replies must not re-run SyncTeX.
  const markerSourceKey = useMemo(
    () =>
      JSON.stringify(
        comments
          .filter((comment) => comment.status !== "resolved")
          .map((comment) => [
            comment.id,
            comment.file,
            comment.anchorText,
            comment.contextBefore,
            comment.contextAfter,
            comment.range,
          ]),
      ),
    [comments],
  );
  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  // biome-ignore lint/correctness/useExhaustiveDependencies: markerSourceKey intentionally gates re-runs; comments are read via ref.
  useEffect(() => {
    if (!markerArtifact || !markersCurrent || !daemon.projectPath) return;
    const projectPath = daemon.projectPath;
    let cancelled = false;
    // Debounce so bursts of registry updates and builds trigger one batched SyncTeX pass.
    const timer = window.setTimeout(() => {
      const pending = commentsRef.current.filter((comment) => comment.status !== "resolved");
      const texts = new Map<string, Promise<string | null>>();
      const readOnce = (file: string) => {
        let text = texts.get(file);
        if (!text) {
          text = daemon.readFile(file).catch(() => null);
          texts.set(file, text);
        }
        return text;
      };
      const markers: CommentMarker[] = [];
      const queue = [...pending];
      const worker = async () => {
        for (let comment = queue.shift(); comment; comment = queue.shift()) {
          if (cancelled) return;
          try {
            const text = await readOnce(comment.file);
            const range = text === null ? null : reanchor(comment, text);
            if (!range) continue;
            const result = await latexCompiler.forwardSync({
              pdfPath: markerArtifact.path,
              texPath: pathSync.join(projectPath, comment.file),
              line: range.startLine,
              column: range.startCol,
            });
            const marker = markerFromSync(comment, markerArtifact.path, result);
            if (marker) markers.push(marker);
          } catch {
            // Comments outside the build or without a SyncTeX match simply get no marker.
          }
        }
      };
      void Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker)).then(() => {
        if (!cancelled && latexCompiler.canCommentOnArtifact(markerArtifact))
          setCommentMarkers({
            artifactPath: markerArtifact.path,
            revision: markerArtifact.revision,
            markers,
          });
      });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    markerSourceKey,
    daemon.projectPath,
    daemon.readFile,
    latexCompiler.forwardSync,
    latexCompiler.canCommentOnArtifact,
    markerArtifact,
    markersCurrent,
  ]);
  const visibleCommentMarkers = useMemo(() => {
    if (
      !markerArtifact ||
      !markersCurrent ||
      commentMarkers?.artifactPath !== markerArtifact.path ||
      commentMarkers.revision !== markerArtifact.revision
    )
      return [];
    const active = new Map(
      comments
        .filter((comment) => comment.status !== "resolved")
        .map((comment) => [comment.id, comment.body]),
    );
    return commentMarkers.markers.flatMap((marker) => {
      const body = active.get(marker.id);
      if (body === undefined) return [];
      const text = body.trim().replace(/\s+/g, " ");
      return [{ ...marker, excerpt: text.length > 75 ? `${text.slice(0, 72)}…` : text }];
    });
  }, [comments, commentMarkers, markerArtifact, markersCurrent]);

  const [texpressoHighlight, setTexpressoHighlight] = useState<TexpressoHighlight | null>(null);

  const handleTexpressoClick = useCallback(
    async (page: TexpressoPage, x: number, y: number) => {
      if (!daemon.projectPath) return;
      try {
        const result = await latexCompiler.searchTexpresso<SynctexResult>(page, {
          direction: "inverse",
          x,
          y,
        });
        if (!result) return;
        const file = projectRelativePath(daemon.projectPath, result.file);
        if (!file) return;
        await handleFileSelect(file);
        setPendingGoToLine(result.line);
      } catch {
        toast("Could not find a source location for this image position.", "error");
      }
    },
    [
      daemon.projectPath,
      handleFileSelect,
      latexCompiler.searchTexpresso,
      setPendingGoToLine,
      toast,
    ],
  );

  const handleForwardSync = useCallback(
    async (line?: number, column?: number) => {
      if (!daemon.projectPath) return;
      const targetTex =
        selectedFile && /\.tex$/i.test(selectedFile)
          ? selectedFile
          : latexSettings.settings.mainFile;
      if (!targetTex) {
        toast("Open a .tex file to sync to PDF.", "error");
        return;
      }
      const fullTexPath = pathSync.join(daemon.projectPath, targetTex);
      try {
        const preview = latexCompiler.texpressoPreview;
        const image = preview.page;
        if (
          image &&
          liveEnabled &&
          proposalView !== "proposed" &&
          latexCompiler.texpressoStatus?.synctexPrecision &&
          texpressoImageMode(
            latexSettings.settings.experimentalTexpresso,
            latexCompiler.texpressoStatus.available,
            preview,
          )
        ) {
          const position = await latexCompiler.searchTexpresso<TexpressoForwardPosition>(image, {
            direction: "forward",
            file: fullTexPath,
            line: line ?? cursorPosition.line,
          });
          if (!position) return;
          const generation =
            position.page === image.page && position.revision === image.revision
              ? image.generation
              : latexCompiler.setTexpressoPage(position.page);
          if (generation !== undefined) {
            openPdfPreview();
            setTexpressoHighlight({ ...position, generation, nonce: Date.now() });
          }
          return;
        }
        const artifact = latexCompiler.getDisplayedArtifact();
        if (artifact?.projectPath !== daemon.projectPath) {
          toast("Compile a PDF first to sync cursor position.", "error");
          return;
        }
        const res = await latexCompiler.forwardSync({
          pdfPath: artifact.path,
          texPath: fullTexPath,
          line: line ?? cursorPosition.line,
          column: column ?? cursorPosition.column,
        });
        if (latexCompiler.getDisplayedArtifact()?.path !== artifact.path) return;
        openPdfPreview();
        setPdfHighlightTarget({
          page: res.page,
          x: res.h,
          y: res.v,
          width: res.width,
          height: res.height,
          nonce: Date.now(),
          pdfPath: artifact.path,
        });
      } catch (err) {
        console.error("SyncTeX lookup failed:", err);
        toast("Could not resolve PDF location for this source line.", "error");
      }
    },
    [
      cursorPosition.column,
      cursorPosition.line,
      daemon.projectPath,
      latexCompiler,
      latexSettings.settings.experimentalTexpresso,
      latexSettings.settings.mainFile,
      liveEnabled,
      openPdfPreview,
      proposalView,
      selectedFile,
      toast,
    ],
  );

  const historyDiffRequestIdRef = useRef(0);
  const historyCommitRequestIdRef = useRef(0);

  const isViewingWorktreeHistory = Boolean(
    showThreadHistory && activeWorktreePath && !activeWorkspaceThread?.archived,
  );
  const activeHistoryDir = isViewingWorktreeHistory ? activeWorktreePath : daemon.projectPath;
  const activeHistoryGitStatus = isViewingWorktreeHistory ? worktreeGitStatus : gitStatus;
  const activeHistoryStagedChanges = useMemo(
    () => (activeHistoryGitStatus?.changes ?? []).filter((c) => c.staged),
    [activeHistoryGitStatus?.changes],
  );
  const activeHistoryUnstagedChanges = useMemo(
    () => (activeHistoryGitStatus?.changes ?? []).filter((c) => !c.staged),
    [activeHistoryGitStatus?.changes],
  );
  useEffect(() => {
    void activeHistoryDir;
    gitDiffRequestIdRef.current += 1;
    historyDiffRequestIdRef.current += 1;
    historyCommitRequestIdRef.current += 1;
    setGitDiffPreview(null);
    setHistoryDiffPreview(null);
    setSelectedHistoryCommit(null);
    setHistoryCommitDiff(null);
    setEditorViewMode("file");
  }, [activeHistoryDir]);

  const handlePreviewHistoryFileDiff = useCallback(
    async (path: string, staged: boolean) => {
      if (!activeHistoryDir) return;
      const requestId = historyDiffRequestIdRef.current + 1;
      historyDiffRequestIdRef.current = requestId;
      historyCommitRequestIdRef.current += 1;
      setSelectedHistoryCommit(null);
      setHistoryCommitDiff(null);
      setHistoryDiffPreview({
        path,
        staged,
        content: "",
        isLoading: true,
        error: null,
      });
      try {
        const content = isViewingWorktreeHistory
          ? await invoke<string>("git_diff", { dir: activeHistoryDir, file: path, staged })
          : await daemon.gitDiff(path, staged);
        if (historyDiffRequestIdRef.current !== requestId) return;
        setHistoryDiffPreview({
          path,
          staged,
          content,
          isLoading: false,
          error: null,
        });
      } catch (error) {
        if (historyDiffRequestIdRef.current !== requestId) return;
        setHistoryDiffPreview({
          path,
          staged,
          content: "",
          isLoading: false,
          error: String(error),
        });
      }
    },
    [activeHistoryDir, daemon, isViewingWorktreeHistory],
  );

  const handleSelectHistoryCommit = useCallback(
    async (entry: GitLogEntry) => {
      if (!activeHistoryDir) return;
      const requestId = historyCommitRequestIdRef.current + 1;
      historyCommitRequestIdRef.current = requestId;
      historyDiffRequestIdRef.current += 1;
      setHistoryDiffPreview(null);
      setSelectedHistoryCommit(entry);
      setHistoryCommitDiff({
        entry,
        content: "",
        isLoading: true,
        error: null,
      });
      try {
        const content = await invoke<string>("git_commit_diff", {
          dir: activeHistoryDir,
          hash: entry.hash,
        });
        if (historyCommitRequestIdRef.current !== requestId) return;
        setHistoryCommitDiff({
          entry,
          content,
          isLoading: false,
          error: null,
        });
      } catch (error) {
        if (historyCommitRequestIdRef.current !== requestId) return;
        setHistoryCommitDiff({
          entry,
          content: "",
          isLoading: false,
          error: String(error),
        });
      }
    },
    [activeHistoryDir],
  );

  const loadDiffPreview = useCallback(
    async (
      path: string,
      staged: boolean,
      requestIdRef: React.MutableRefObject<number>,
      setPreview: React.Dispatch<React.SetStateAction<GitDiffPreviewState | null>>,
    ) => {
      const requestId = requestIdRef.current + 1;
      requestIdRef.current = requestId;

      setPreview({
        path,
        staged,
        content: "",
        isLoading: true,
        error: null,
      });

      try {
        const content = await daemon.gitDiff(path, staged);
        if (requestIdRef.current !== requestId) return;
        setPreview({
          path,
          staged,
          content,
          isLoading: false,
          error: null,
        });
      } catch (error) {
        if (requestIdRef.current !== requestId) return;
        setPreview({
          path,
          staged,
          content: "",
          isLoading: false,
          error: String(error),
        });
      }
    },
    [daemon],
  );

  const loadGitDiffPreview = useCallback(
    (path: string, staged: boolean) =>
      loadDiffPreview(path, staged, gitDiffRequestIdRef, setGitDiffPreview),
    [loadDiffPreview],
  );

  const _handlePreviewGitDiff = useCallback(
    async (path: string, staged: boolean) => {
      setOpenTabs((prev) => {
        if (prev.includes(path)) return prev;
        return [...prev, path];
      });
      setSelectedFile(path);
      setBinaryPreviewUrl(null);
      setEditorViewMode("git-diff");
      await loadGitDiffPreview(path, staged);
    },
    [loadGitDiffPreview],
  );

  useEffect(() => {
    if (selectedFile && !openTabs.includes(selectedFile)) {
      setOpenTabs((prev) => [...prev, selectedFile]);
    }
  }, [selectedFile, openTabs]);

  // Handle file changes - deletion and external modifications
  useEffect(() => {
    if (!daemon.lastFileChange || processedFileChangeRef.current === daemon.lastFileChange) return;
    processedFileChangeRef.current = daemon.lastFileChange;

    const { path, kind } = daemon.lastFileChange;
    if (shouldIgnoreRenameChangeRef.current?.(path)) return;

    // Agent writes, git changes and deletions use the same revision as editor saves.
    if (
      (kind === "remove" || mayHaveNewContents(kind)) &&
      isLatexBuildInput(path) &&
      !isLocallyModified(path)
    ) {
      const editedAt = markSourceEdited();
      if (daemon.projectPath && latexSettings.settings.mainFile && hasAnyCompiler) {
        scheduleAutoCompile({
          directory: daemon.projectPath,
          mainFile: latexSettings.settings.mainFile,
          editedAt,
          removedSource: kind === "remove" ? path : undefined,
        });
      }
    }

    if (kind === "remove") {
      if (splitPane?.openTabs.includes(path)) {
        setSplitPane(null);
      }
      // Check if the deleted file is in open tabs
      setOpenTabs((prev) => {
        if (!prev.includes(path)) return prev;

        const newTabs = prev.filter((p) => p !== path);

        // If the deleted file was selected, switch to another tab
        if (selectedFile === path) {
          if (newTabs.length > 0) {
            const nextFile = newTabs[0];
            if (nextFile) {
              handleFileSelect(nextFile);
            }
          } else {
            setSelectedFile(undefined);
            setFileContent("");
            setBinaryPreviewUrl(null);
            setGitDiffPreview(null);
            setEditorViewMode("file");
          }
        }

        return newTabs;
      });
    } else if (mayHaveNewContents(kind) && !isLocallyModified(path)) {
      const projectPath = daemon.projectPath;
      const reloadPrimary = path === selectedFile && getFileType(path) === "text";
      const reloadSplit = path === splitPane?.selectedFile && !splitPane.binaryPreviewUrl;
      if (reloadPrimary || reloadSplit) {
        daemon
          .readFile(path)
          .then((content) => {
            if (
              content === null ||
              currentProjectRef.current !== projectPath ||
              isLocallyModified(path)
            ) {
              return;
            }
            if (reloadPrimary && selectedFileRef.current === path) {
              setFileContent(content);
            }
            if (reloadSplit) {
              setSplitPane((prev) => {
                if (!prev || prev.selectedFile !== path) return prev;
                return {
                  ...prev,
                  content,
                  error: null,
                };
              });
            }
          })
          .catch((err) => {
            console.error("Failed to reload changed file:", err);
          });
      }
    }
  }, [
    daemon.lastFileChange,
    daemon.projectPath,
    hasAnyCompiler,
    markSourceEdited,
    scheduleAutoCompile,
    latexSettings.settings.mainFile,
    selectedFile,
    getFileType,
    handleFileSelect,
    isLocallyModified,
    daemon,
    splitPane,
  ]);

  const handleCloseTab = useCallback(
    (path: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      setOpenTabs((prev) => {
        const newTabs = prev.filter((p) => p !== path);
        if (selectedFile === path) {
          const idx = prev.indexOf(path);
          const newSelected = newTabs[Math.min(idx, newTabs.length - 1)];
          if (newSelected) {
            handleFileSelect(newSelected);
          } else {
            setSelectedFile(undefined);
            setFileContent("");
            setBinaryPreviewUrl(null);
            setGitDiffPreview(null);
            setEditorViewMode("file");
          }
        }
        return newTabs;
      });
    },
    [selectedFile, handleFileSelect],
  );

  const handleCloseOtherTabs = useCallback(
    (keepPath: string) => {
      setOpenTabs([keepPath]);
      if (selectedFile !== keepPath) {
        handleFileSelect(keepPath);
      }
    },
    [selectedFile, handleFileSelect],
  );

  const handleCloseTabsToLeft = useCallback(
    (path: string) => {
      setOpenTabs((prev) => {
        const idx = prev.indexOf(path);
        if (idx <= 0) return prev;
        const newTabs = prev.slice(idx);
        if (selectedFile && !newTabs.includes(selectedFile)) {
          handleFileSelect(path);
        }
        return newTabs;
      });
    },
    [selectedFile, handleFileSelect],
  );

  const handleCloseTabsToRight = useCallback(
    (path: string) => {
      setOpenTabs((prev) => {
        const idx = prev.indexOf(path);
        if (idx === prev.length - 1) return prev;
        const newTabs = prev.slice(0, idx + 1);
        if (selectedFile && !newTabs.includes(selectedFile)) {
          handleFileSelect(path);
        }
        return newTabs;
      });
    },
    [selectedFile, handleFileSelect],
  );

  const handleCloseAllTabs = useCallback(() => {
    setOpenTabs([]);
    setSelectedFile(undefined);
    setFileContent("");
    setGitDiffPreview(null);
    setEditorViewMode("file");
    setSplitPane(null);
  }, []);

  const handleReorderTabs = useCallback(
    (draggedPath: string, targetPath: string, position: TabReorderPosition) => {
      if (draggedPath === targetPath) return;

      setOpenTabs((prev) => {
        const fromIndex = prev.indexOf(draggedPath);
        const targetIndex = prev.indexOf(targetPath);
        if (fromIndex < 0 || targetIndex < 0) return prev;

        const reordered = [...prev];
        const [movedTab] = reordered.splice(fromIndex, 1);
        if (!movedTab) return prev;

        const targetAfterRemoval = reordered.indexOf(targetPath);
        if (targetAfterRemoval < 0) return prev;

        const insertIndex = position === "before" ? targetAfterRemoval : targetAfterRemoval + 1;
        reordered.splice(insertIndex, 0, movedTab);
        return reordered;
      });
    },
    [],
  );

  const closeSplitPane = useCallback(() => {
    if (splitContentSaveTimeoutRef.current) {
      clearTimeout(splitContentSaveTimeoutRef.current);
      splitContentSaveTimeoutRef.current = null;
    }
    pendingSourceWritesRef.current.split = undefined;
    setSplitPane(null);
  }, []);

  const openFileInSplitPane = useCallback(
    async (path: string, side: SplitPaneSide, options?: { moveFromPrimary?: boolean }) => {
      const resolvedPath = resolveSelectablePath(path);
      const fileType = getFileType(resolvedPath);
      const requestId = splitLoadRequestIdRef.current + 1;
      splitLoadRequestIdRef.current = requestId;

      if (splitContentSaveTimeoutRef.current) {
        clearTimeout(splitContentSaveTimeoutRef.current);
        splitContentSaveTimeoutRef.current = null;
      }

      if (options?.moveFromPrimary) {
        setOpenTabs((prev) => {
          if (!prev.includes(resolvedPath)) return prev;

          const idx = prev.indexOf(resolvedPath);
          const newTabs = prev.filter((p) => p !== resolvedPath);
          if (selectedFile === resolvedPath) {
            const nextFile = newTabs[Math.min(idx, newTabs.length - 1)];
            if (nextFile) {
              void handleFileSelect(nextFile);
            } else {
              setSelectedFile(undefined);
              setFileContent("");
              setBinaryPreviewUrl(null);
              setGitDiffPreview(null);
              setEditorViewMode("file");
            }
          }
          return newTabs;
        });
      }

      if (fileType === "text") {
        setSplitPane((prev) => {
          const base: SplitPaneState = prev ?? {
            side,
            openTabs: [],
            selectedFile: undefined,
            content: "",
            isLoading: false,
            error: null,
            binaryPreviewUrl: null,
            pdfRefreshKey: 0,
          };
          return {
            ...base,
            side,
            openTabs: base.openTabs.includes(resolvedPath)
              ? base.openTabs
              : [...base.openTabs, resolvedPath],
            selectedFile: resolvedPath,
            content: "",
            isLoading: true,
            error: null,
            binaryPreviewUrl: null,
          };
        });

        try {
          const content = await daemon.readFile(resolvedPath);
          if (splitLoadRequestIdRef.current !== requestId) return;
          if (content !== null) rememberAgentEditFile(resolvedPath, content, daemon.projectPath);
          setSplitPane((prev) => {
            if (!prev || prev.selectedFile !== resolvedPath) return prev;
            return {
              ...prev,
              side,
              content: failedSourceWrites[resolvedPath] ?? content ?? "",
              isLoading: false,
              error: null,
              binaryPreviewUrl: null,
            };
          });
        } catch (err) {
          if (splitLoadRequestIdRef.current !== requestId) return;
          const errorStr = String(err);
          if (errorStr.includes("FILE_NOT_FOUND")) {
            toast(`File "${pathSync.basename(resolvedPath)}" no longer exists`, "error");
            setSplitPane(null);
            return;
          }
          setSplitPane((prev) => {
            if (!prev || prev.selectedFile !== resolvedPath) return prev;
            return {
              ...prev,
              isLoading: false,
              error: errorStr,
            };
          });
        }
        return;
      }

      const fullPath = daemon.projectPath
        ? pathSync.join(daemon.projectPath, resolvedPath)
        : resolvedPath;
      setSplitPane((prev) => {
        const base: SplitPaneState = prev ?? {
          side,
          openTabs: [],
          selectedFile: undefined,
          content: "",
          isLoading: false,
          error: null,
          binaryPreviewUrl: null,
          pdfRefreshKey: 0,
        };
        return {
          ...base,
          side,
          openTabs: base.openTabs.includes(resolvedPath)
            ? base.openTabs
            : [...base.openTabs, resolvedPath],
          selectedFile: resolvedPath,
          content: "",
          isLoading: false,
          error: null,
          binaryPreviewUrl: convertFileSrc(fullPath, "project-asset"),
          pdfRefreshKey: 0,
        };
      });
    },
    [
      daemon,
      failedSourceWrites,
      getFileType,
      resolveSelectablePath,
      toast,
      selectedFile,
      handleFileSelect,
      rememberAgentEditFile,
    ],
  );

  const handleSplitContentChange = useCallback(
    (content: string) => {
      setSplitPane((prev) => {
        if (!prev || prev.binaryPreviewUrl) return prev;
        return {
          ...prev,
          content,
        };
      });

      if (splitContentSaveTimeoutRef.current) {
        clearTimeout(splitContentSaveTimeoutRef.current);
      }

      const fileToSave = splitPane?.selectedFile;
      if (!fileToSave) return;
      const editedAt =
        fileToSave && isLatexBuildInput(fileToSave)
          ? markSourceEdited(undefined, { path: fileToSave, text: content })
          : undefined;
      pendingSourceWritesRef.current.split = fileToSave;

      const timer = setTimeout(
        async () => {
          let saved = false;
          try {
            saved = await daemon.writeFile(fileToSave, content);
            if (!saved || currentProjectRef.current !== daemon.projectPath) return;
            lastSaveTimesRef.current.set(fileToSave, Date.now());
            rememberAgentEditFile(fileToSave, content, daemon.projectPath);
            score.recordUser("edit", fileToSave);
            if (
              splitContentSaveTimeoutRef.current === timer &&
              daemon.projectPath &&
              latexSettings.settings.mainFile &&
              hasAnyCompiler &&
              editedAt !== undefined
            ) {
              scheduleAutoCompile({
                directory: daemon.projectPath,
                mainFile: latexSettings.settings.mainFile,
                editedAt,
                savedSource: { path: fileToSave, text: content },
              });
            }
          } catch (error) {
            console.error("Failed to save split pane file:", error);
          } finally {
            if (splitContentSaveTimeoutRef.current === timer) {
              splitContentSaveTimeoutRef.current = null;
              pendingSourceWritesRef.current.split = undefined;
              if (currentProjectRef.current === daemon.projectPath) {
                rememberSaveResult(fileToSave, content, saved);
              }
            }
          }
        },
        liveEnabled && editedAt !== undefined ? LIVE_DRAFT_DELAY_MS : 500,
      );
      splitContentSaveTimeoutRef.current = timer;
    },
    [
      daemon,
      hasAnyCompiler,
      liveEnabled,
      markSourceEdited,
      scheduleAutoCompile,
      latexSettings.settings.mainFile,
      rememberAgentEditFile,
      rememberSaveResult,
      score.recordUser,
      splitPane?.selectedFile,
    ],
  );

  const handleSplitTabSelect = useCallback(
    (path: string) => {
      if (!splitPane) return;
      void openFileInSplitPane(path, splitPane.side);
    },
    [splitPane, openFileInSplitPane],
  );

  const handleSplitCloseTab = useCallback(
    (path: string) => {
      if (!splitPane) return;

      const idx = splitPane.openTabs.indexOf(path);
      if (idx < 0) return;
      const newTabs = splitPane.openTabs.filter((p) => p !== path);
      if (newTabs.length === 0) {
        closeSplitPane();
        return;
      }

      const nextSelected =
        splitPane.selectedFile === path
          ? newTabs[Math.min(idx, newTabs.length - 1)]
          : (splitPane.selectedFile ?? newTabs[0]);

      setSplitPane((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          openTabs: newTabs,
          selectedFile: nextSelected,
        };
      });

      if (splitPane.selectedFile === path && nextSelected) {
        void openFileInSplitPane(nextSelected, splitPane.side);
      }
    },
    [splitPane, closeSplitPane, openFileInSplitPane],
  );

  const handleSplitCloseOtherTabs = useCallback(
    (keepPath: string) => {
      if (!splitPane) return;
      setSplitPane((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          openTabs: [keepPath],
          selectedFile: keepPath,
        };
      });
      if (splitPane.selectedFile !== keepPath) {
        void openFileInSplitPane(keepPath, splitPane.side);
      }
    },
    [splitPane, openFileInSplitPane],
  );

  const handleSplitCloseTabsToLeft = useCallback(
    (path: string) => {
      if (!splitPane) return;
      const idx = splitPane.openTabs.indexOf(path);
      if (idx <= 0) return;
      const newTabs = splitPane.openTabs.slice(idx);
      setSplitPane((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          openTabs: newTabs,
          selectedFile:
            prev.selectedFile && newTabs.includes(prev.selectedFile) ? prev.selectedFile : path,
        };
      });
      if (splitPane.selectedFile && !newTabs.includes(splitPane.selectedFile)) {
        void openFileInSplitPane(path, splitPane.side);
      }
    },
    [splitPane, openFileInSplitPane],
  );

  const handleSplitCloseTabsToRight = useCallback(
    (path: string) => {
      if (!splitPane) return;
      const idx = splitPane.openTabs.indexOf(path);
      if (idx === splitPane.openTabs.length - 1) return;
      const newTabs = splitPane.openTabs.slice(0, idx + 1);
      setSplitPane((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          openTabs: newTabs,
          selectedFile:
            prev.selectedFile && newTabs.includes(prev.selectedFile) ? prev.selectedFile : path,
        };
      });
      if (splitPane.selectedFile && !newTabs.includes(splitPane.selectedFile)) {
        void openFileInSplitPane(path, splitPane.side);
      }
    },
    [splitPane, openFileInSplitPane],
  );

  const handleSplitReorderTabs = useCallback(
    (draggedPath: string, targetPath: string, position: TabReorderPosition) => {
      if (draggedPath === targetPath) return;
      setSplitPane((prev) => {
        if (!prev) return prev;
        const fromIndex = prev.openTabs.indexOf(draggedPath);
        const targetIndex = prev.openTabs.indexOf(targetPath);
        if (fromIndex < 0 || targetIndex < 0) return prev;

        const reordered = [...prev.openTabs];
        const [movedTab] = reordered.splice(fromIndex, 1);
        if (!movedTab) return prev;

        const targetAfterRemoval = reordered.indexOf(targetPath);
        if (targetAfterRemoval < 0) return prev;

        const insertIndex = position === "before" ? targetAfterRemoval : targetAfterRemoval + 1;
        reordered.splice(insertIndex, 0, movedTab);
        return {
          ...prev,
          openTabs: reordered,
        };
      });
    },
    [],
  );

  const resolveSplitDropSide = useCallback(
    (clientX: number, clientY: number, source: DragSourcePane): SplitPaneSide | null => {
      const container = editorWorkspaceRef.current;
      if (!container) return null;

      const rect = container.getBoundingClientRect();
      const isInsideEditorWorkspace =
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom;

      if (!isInsideEditorWorkspace) return null;

      const hoveredSide: SplitPaneSide = clientX < rect.left + rect.width / 2 ? "left" : "right";

      if (!splitPane) return source === "primary" ? hoveredSide : null;

      const splitSide: SplitPaneSide = splitPane.side;
      const primarySide: SplitPaneSide = splitSide === "left" ? "right" : "left";

      if (source === "primary") {
        return hoveredSide === splitSide ? splitSide : null;
      }

      return hoveredSide === primarySide ? primarySide : null;
    },
    [splitPane],
  );

  const handleEditorTabDragMove = useCallback(
    (payload: TabDragMovePayload | null) => {
      if (!payload) {
        setSplitDropHint(null);
        return;
      }

      setSplitDropHint(resolveSplitDropSide(payload.clientX, payload.clientY, "primary"));
    },
    [resolveSplitDropSide],
  );

  const moveTabFromSplitToPrimary = useCallback(
    (path: string) => {
      if (!splitPane) return;
      const resolvedPath = resolveSelectablePath(path);
      const currentIndex = splitPane.openTabs.indexOf(resolvedPath);
      if (currentIndex < 0) return;

      const nextTabs = splitPane.openTabs.filter((p) => p !== resolvedPath);
      if (nextTabs.length === 0) {
        closeSplitPane();
      } else {
        const nextSelected =
          splitPane.selectedFile === resolvedPath
            ? nextTabs[Math.min(currentIndex, nextTabs.length - 1)]
            : (splitPane.selectedFile ?? nextTabs[0]);

        setSplitPane((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            openTabs: nextTabs,
            selectedFile: nextSelected,
          };
        });

        if (splitPane.selectedFile === resolvedPath && nextSelected) {
          void openFileInSplitPane(nextSelected, splitPane.side);
        }
      }

      void handleFileSelect(resolvedPath);
    },
    [splitPane, resolveSelectablePath, closeSplitPane, openFileInSplitPane, handleFileSelect],
  );

  const handleSplitTabDragMove = useCallback(
    (payload: TabDragMovePayload | null) => {
      if (!payload) {
        setSplitDropHint(null);
        return;
      }

      setSplitDropHint(resolveSplitDropSide(payload.clientX, payload.clientY, "split"));
    },
    [resolveSplitDropSide],
  );

  const handleEditorTabDragEnd = useCallback(
    (payload: TabDragEndPayload) => {
      setSplitDropHint(null);
      if (payload.dropTarget.type !== "outside") return;

      const side = resolveSplitDropSide(payload.clientX, payload.clientY, "primary");
      if (!side) return;

      void openFileInSplitPane(payload.tabId, side, { moveFromPrimary: true });
    },
    [openFileInSplitPane, resolveSplitDropSide],
  );

  const handleSplitTabDragEnd = useCallback(
    (payload: TabDragEndPayload) => {
      setSplitDropHint(null);
      if (payload.dropTarget.type !== "outside") return;

      const side = resolveSplitDropSide(payload.clientX, payload.clientY, "split");
      if (!side || !splitPane) return;

      const primarySide: SplitPaneSide = splitPane.side === "left" ? "right" : "left";
      if (side !== primarySide) return;

      moveTabFromSplitToPrimary(payload.tabId);
    },
    [resolveSplitDropSide, splitPane, moveTabFromSplitToPrimary],
  );

  const splitPaneTabs = useMemo(
    (): TabItem[] =>
      splitPane?.openTabs.map((path) => ({
        id: path,
        label: pathSync.basename(path),
        title: path,
        voiceDot: fileVoiceDots[path]?.[0],
      })) ?? [],
    [fileVoiceDots, splitPane?.openTabs],
  );

  const renderSplitPane = useCallback(
    (side: SplitPaneSide) => {
      if (!splitPane || splitPane.side !== side) return null;
      const splitSelectedFile = splitPane.selectedFile;
      const splitFileType = splitSelectedFile ? getFileType(splitSelectedFile) : "text";

      return (
        <div className="h-full min-h-0 flex flex-col overflow-hidden">
          {splitSelectedFile && (
            <div>
              <TabBar
                tabs={splitPaneTabs}
                activeTab={splitSelectedFile}
                onTabSelect={handleSplitTabSelect}
                onTabClose={handleSplitCloseTab}
                onTabReorder={handleSplitReorderTabs}
                onTabDragMove={handleSplitTabDragMove}
                onTabDragEnd={handleSplitTabDragEnd}
                onCloseOthers={handleSplitCloseOtherTabs}
                onCloseToLeft={handleSplitCloseTabsToLeft}
                onCloseToRight={handleSplitCloseTabsToRight}
                onCloseAll={closeSplitPane}
                variant="editor"
              />
            </div>
          )}

          <div className="flex-1 min-h-0">
            {!splitSelectedFile ? (
              <div className="h-full flex items-center justify-center px-6 text-sm text-muted">
                Drag a tab here to open a second editor group.
              </div>
            ) : splitPane.isLoading ? (
              <EditorSkeleton className="h-full" />
            ) : splitPane.error ? (
              <div className="h-full flex items-center justify-center px-6 text-sm text-muted">
                Failed to load file: {splitPane.error}
              </div>
            ) : splitPane.binaryPreviewUrl ? (
              <div className="h-full flex items-center justify-center overflow-auto p-4 bg-accent-hover">
                {splitFileType === "image" ? (
                  <Image
                    unoptimized
                    src={splitPane.binaryPreviewUrl}
                    alt={splitSelectedFile}
                    width={1200}
                    height={900}
                    className="max-w-full max-h-full object-contain"
                  />
                ) : splitFileType === "pdf" ? (
                  <PdfViewer
                    src={splitPane.binaryPreviewUrl}
                    refreshKey={splitPane.pdfRefreshKey}
                    onSynctexClick={handleSplitSynctexClick}
                  />
                ) : (
                  <iframe
                    key={splitPane.pdfRefreshKey}
                    src={splitPane.binaryPreviewUrl}
                    sandbox=""
                    className="w-full h-full border-0"
                    title={`PDF: ${splitSelectedFile}`}
                  />
                )}
              </div>
            ) : (
              <EditorErrorBoundary>
                <MonacoEditor
                  onToggleSidebar={toggleSidebar}
                  content={splitPane.content}
                  readOnly={false}
                  onContentChange={handleSplitContentChange}
                  language={getFileLanguage(splitSelectedFile)}
                  filePath={splitSelectedFile}
                  attributedEdits={attributedEdits.filter(
                    (edit) =>
                      edit.status !== "rejected" &&
                      edit.filePath === splitSelectedFile &&
                      edit.after === splitPane.content,
                  )}
                  onKeepEdit={keepAttributedEdit}
                  onUndoEdit={undoAttributedEdit}
                  bibEntries={bibEntries}
                  texLabels={texLabels}
                  onCompileShortcut={() => {
                    void handleCompileWithDetection();
                  }}
                  editorSettings={editorSettings.settings}
                  editorTheme={editorSettings.editorTheme}
                  className="h-full"
                />
              </EditorErrorBoundary>
            )}
          </div>
        </div>
      );
    },
    [
      toggleSidebar,
      attributedEdits,
      keepAttributedEdit,
      undoAttributedEdit,
      splitPane,
      getFileType,
      closeSplitPane,
      splitPaneTabs,
      handleSplitTabSelect,
      handleSplitCloseTab,
      handleSplitReorderTabs,
      handleSplitTabDragMove,
      handleSplitTabDragEnd,
      handleSplitCloseOtherTabs,
      handleSplitCloseTabsToLeft,
      handleSplitCloseTabsToRight,
      handleSplitSynctexClick,
      handleSplitContentChange,
      handleCompileWithDetection,
      bibEntries,
      texLabels,
      getFileLanguage,
      editorSettings.settings,
      editorSettings.editorTheme,
    ],
  );

  // Convert openTabs to TabItem format for TabBar
  const editorTabs = useMemo(
    (): TabItem[] =>
      openTabs.map((path) => ({
        id: path,
        label: pathSync.basename(path),
        title: path,
        voiceDot: fileVoiceDots[path]?.[0],
      })),
    [fileVoiceDots, openTabs],
  );

  useEffect(() => {
    let cancelled = false;
    const { startMs, endMs } = computeDateRange("today");
    void queryUsageLog({
      startMs,
      endMs,
      projectPath: daemon.projectPath ?? undefined,
    })
      .then((res) => {
        if (cancelled) return;
        setTodayUsageByProvider(
          res.byProvider
            .filter((entry) => (entry.summary.inputTokens ?? 0) > 0)
            .map((entry) => ({
              providerId: entry.provider,
              tokens: entry.summary.inputTokens ?? 0,
            })),
        );
        setTodayCachePercent(
          res.total.cacheShare != null ? Math.round(res.total.cacheShare * 100) : null,
        );
      })
      .catch(() => {
        if (!cancelled) {
          setTodayUsageByProvider([]);
          setTodayCachePercent(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [daemon.projectPath]);

  const gitStatusByPath = useMemo(() => {
    const map: Record<string, string> = {};
    if (!gitStatus?.changes) return map;
    for (const change of gitStatus.changes) {
      const normalized = change.path.replace(/\\/g, "/").replace(/^\.\//, "");
      const code =
        change.status === "conflict"
          ? "!"
          : change.status === "modified"
            ? "M"
            : change.status === "added"
              ? "A"
              : change.status === "deleted"
                ? "D"
                : change.status === "renamed"
                  ? "R"
                  : "?";
      map[normalized] = code;
    }
    return map;
  }, [gitStatus]);

  const errorCountByPath = useMemo(() => {
    const map: Record<string, number> = {};
    for (const diag of latexCompiler.diagnostics) {
      if (diag.severity === "error" && diag.file) {
        const normalized = diag.file.replace(/\\/g, "/").replace(/^\.\//, "");
        map[normalized] = (map[normalized] ?? 0) + 1;
      }
    }
    return map;
  }, [latexCompiler.diagnostics]);

  const handleContentChange = useCallback(
    (content: string) => {
      setFileContent(content);

      if (savingVisualTimeoutRef.current) {
        clearTimeout(savingVisualTimeoutRef.current);
      }

      savingVisualTimeoutRef.current = setTimeout(() => {
        setIsSaving(true);
      }, 300);

      if (contentSaveTimeoutRef.current) {
        clearTimeout(contentSaveTimeoutRef.current);
      }

      const fileToSave = selectedFile;
      const editedAt =
        fileToSave && isLatexBuildInput(fileToSave)
          ? markSourceEdited(undefined, { path: fileToSave, text: content })
          : undefined;
      pendingSourceWritesRef.current.primary = fileToSave;
      const timer = setTimeout(
        async () => {
          let saved = false;
          if (fileToSave) {
            try {
              saved = await daemon.writeFile(fileToSave, content);
              if (saved && currentProjectRef.current === daemon.projectPath) {
                lastSaveTimesRef.current.set(fileToSave, Date.now());
                rememberAgentEditFile(fileToSave, content, daemon.projectPath);
                score.recordUser("edit", fileToSave);
              }
              if (
                contentSaveTimeoutRef.current === timer &&
                saved &&
                currentProjectRef.current === daemon.projectPath &&
                daemon.projectPath &&
                latexSettings.settings.mainFile &&
                hasAnyCompiler &&
                editedAt !== undefined
              ) {
                scheduleAutoCompile({
                  directory: daemon.projectPath,
                  mainFile: latexSettings.settings.mainFile,
                  editedAt,
                  savedSource: { path: fileToSave, text: content },
                });
              }
            } catch (error) {
              console.error("Failed to save file:", error);
            }
          }
          if (contentSaveTimeoutRef.current !== timer) return;
          contentSaveTimeoutRef.current = null;
          pendingSourceWritesRef.current.primary = undefined;
          if (fileToSave && currentProjectRef.current === daemon.projectPath) {
            rememberSaveResult(fileToSave, content, saved);
          }
          if (savingVisualTimeoutRef.current) {
            clearTimeout(savingVisualTimeoutRef.current);
            savingVisualTimeoutRef.current = null;
          }
          setIsSaving(false);
        },
        liveEnabled && editedAt !== undefined ? LIVE_DRAFT_DELAY_MS : 500,
      );
      contentSaveTimeoutRef.current = timer;
    },
    [
      selectedFile,
      daemon,
      hasAnyCompiler,
      liveEnabled,
      markSourceEdited,
      scheduleAutoCompile,
      latexSettings.settings.mainFile,
      rememberAgentEditFile,
      rememberSaveResult,
      score.recordUser,
    ],
  );

  const handleOpenFolder = useCallback(async () => {
    try {
      if (
        Object.values(pendingSourceWritesRef.current).some(Boolean) ||
        Object.keys(failedSourceWrites).length
      ) {
        throw new Error("Wait for the editor to finish saving");
      }
      const opened = await daemon.setProject(
        undefined,
        recentProjects.projects.map((project) => project.path),
      );
      if (!opened) return;
      recentProjects.addProject(opened.path, opened.aliases);
      setShowHomeWorkspace(false);
      setShowRightPanel(true);
    } catch (err) {
      console.error("Failed to open project:", err);
      toast(String(err), "error");
    }
  }, [daemon, failedSourceWrites, recentProjects, toast]);

  const retrySourceSave = async (path: string, content: string) => {
    if (Object.values(pendingSourceWritesRef.current).includes(path)) return;
    const projectPath = daemon.projectPath;
    try {
      if (!(await daemon.writeFile(path, content))) return;
      if (currentProjectRef.current !== projectPath) return;
      lastSaveTimesRef.current.set(path, Date.now());
      rememberAgentEditFile(path, content, projectPath);
      rememberSaveResult(path, content, true);
      score.recordUser("edit", path);
      if (
        projectPath &&
        hasAnyCompiler &&
        latexSettings.settings.mainFile &&
        isLatexBuildInput(path)
      ) {
        const editedAt = markSourceEdited();
        scheduleAutoCompile({
          directory: projectPath,
          mainFile: latexSettings.settings.mainFile,
          editedAt,
          savedSource: { path, text: content },
        });
      }
    } catch (error) {
      toast(String(error), "error");
    }
  };

  const handleOpenRecentProject = useCallback(
    async (path: string) => {
      if (
        path !== daemon.projectPath &&
        (Object.values(pendingSourceWritesRef.current).some(Boolean) ||
          Object.keys(failedSourceWrites).length)
      ) {
        toast("Wait for the editor to finish saving", "error");
        return false;
      }
      try {
        const opened =
          path === daemon.projectPath
            ? { path, aliases: [] }
            : await daemon.setProject(
                path,
                recentProjects.projects.map((project) => project.path),
              );
        if (!opened) return false;
        recentProjects.addProject(opened.path, opened.aliases);
        setShowHomeWorkspace(false);
        setShowRightPanel(true);
        return true;
      } catch (err) {
        console.error("Failed to open project:", err);
        toast(String(err), "error");
        return false;
      }
    },
    [daemon, failedSourceWrites, recentProjects, toast],
  );

  const handleNewLatexProject = async () => {
    try {
      const directory = await invoke<string | null>("create_latex_project");
      if (!directory) return;
      setWorkspaceView("write");
      await handleOpenRecentProject(directory);
    } catch (error) {
      toast(String(error), "error");
    }
  };

  const handleCloneProject = async (url: string) => {
    setShowCloneDialog(false);
    try {
      const path = await invoke<string | null>("git_clone", { url: url.trim() });
      if (!path) return;
      setWorkspaceView("write");
      await handleOpenRecentProject(path);
    } catch (error) {
      toast(String(error), "error");
    }
  };

  const handlePlanRename = useCallback(
    async (node: FileNode, newPath: string) => {
      renamePlanRef.current = null;
      const projectPath = daemon.projectPath;
      if (!projectPath || (node.type === "file" && !/\.tex$/i.test(node.path))) return 0;

      const files = await Promise.all(
        texFiles.map(async (path) => ({ path, content: await daemon.readFile(path) })),
      );
      if (currentProjectRef.current !== projectPath) throw new Error("The active project changed");
      const sourceFiles = files.flatMap(({ path, content }) =>
        content === null ? [] : [{ path, content }],
      );
      const edits = planRenameReferences({
        oldPath: node.path,
        newPath,
        isDirectory: node.type === "directory",
        projectRoot: projectPath,
        mainFile: latexSettings.settings.mainFile,
        files: sourceFiles,
      });
      const originalByPath = new Map(sourceFiles.map((file) => [file.path, file.content]));
      const updatesByPath = new Map<string, RenameReferenceUpdate>();
      for (const edit of edits.reverse()) {
        const before = originalByPath.get(edit.filePath);
        if (before === undefined) continue;
        const previous = updatesByPath.get(edit.filePath)?.after ?? before;
        updatesByPath.set(edit.filePath, {
          path: edit.filePath,
          before,
          after: previous.slice(0, edit.startOffset) + edit.after + previous.slice(edit.endOffset),
        });
      }
      renamePlanRef.current = {
        projectPath,
        oldPath: node.path,
        newPath,
        updates: [...updatesByPath.values()],
      };
      return edits.length;
    },
    [daemon.projectPath, daemon.readFile, latexSettings.settings.mainFile, texFiles],
  );

  const selectProjectThread = useCallback(
    async (thread: ThreadSummary) => {
      setMessageSearchTarget(null);
      try {
        return await loadThread(thread.id, thread.projectPath);
      } catch (error) {
        toast(String(error), "error");
        return null;
      }
    },
    [loadThread, toast],
  );

  const selectChatThread = useCallback(
    async (thread: ThreadSummary) => {
      const loaded = await selectProjectThread(thread);
      if (loaded && compactAgents) {
        if (document.activeElement?.closest('[aria-label="Project threads"]')) {
          chatThreadsToggle.current?.focus({ preventScroll: true });
        }
        setCompactChatPane((pane) => (pane === "threads" ? null : pane));
      }
    },
    [compactAgents, selectProjectThread],
  );

  const handleOpenOrchestrationThread = useCallback(
    async (thread: ThreadSummary) => {
      setWorkspaceView("agents");
      void ensureProviders();
      if (thread.projectPath === daemon.projectPath) {
        await selectProjectThread(thread);
      } else {
        setMessageSearchTarget(null);
        if (await handleOpenRecentProject(thread.projectPath)) setOpeningThread(thread);
      }
    },
    [daemon.projectPath, ensureProviders, handleOpenRecentProject, selectProjectThread],
  );

  const openDelegate = (onCreated?: () => void) => {
    if (!activeWorkspaceThread || activeWorkspaceThread.archived) return;
    setDelegateRequest({ parent: activeWorkspaceThread, onCreated });
    void ensureProviders();
  };

  const handleDelegateTask = async (draft: DelegateDraft) => {
    if (!delegateRequest || delegateRequest.parent.projectPath !== daemon.projectPath) {
      throw new Error("Open a parent thread in this project.");
    }
    const parent = mergedOrchestrationThreads.find(
      (thread) => thread.id === delegateRequest.parent.id,
    );
    if (!parent) throw new Error("Open an active thread to delegate.");
    const child = await agent.delegateMessage(parent, draft);
    if (child.dispatchError) toast(child.dispatchError, "error");
    delegateRequest.onCreated?.();
    setDelegateRequest((current) => (current === delegateRequest ? null : current));
  };

  const handleScheduleThread = async ({
    providerId,
    title,
    prompt,
    runAt,
    repeatIntervalMs,
  }: ScheduleThreadInput) => {
    if (!daemon.projectPath) throw new Error("Open a project");
    const settings = agentSettings.settings;
    const thread = await invoke<AgentThread>("agent_create_thread", {
      projectPath: daemon.projectPath,
      providerId,
      title,
      model: settings.defaultModelByProvider[providerId],
      reasoningEffort: settings.defaultEffortByProvider[providerId],
      interactionMode: settings.defaultInteractionMode,
      runtimeMode: settings.defaultRuntimeMode,
    });
    await invoke("agent_set_thread_schedule", {
      projectPath: daemon.projectPath,
      threadId: thread.summary.id,
      schedule: { prompt, runAt, repeatIntervalMs },
    });
    await orchestration.refreshThreads();
  };

  const handleCreateThreadWorktree = async () => {
    if (!activeWorkspaceThread) return;
    await invoke("agent_create_worktree", {
      projectPath: activeWorkspaceThread.projectPath,
      threadId: activeWorkspaceThread.id,
    });
    await orchestration.refreshThreads();
  };

  const currentPdf = latexCompiler.displayedArtifact ?? latexCompiler.previewArtifact;
  const captureCurrentPdf = useCallback(async () => {
    if (!currentPdf || currentPdf.projectPath !== currentProjectRef.current) {
      throw new Error("Compile the current project to attach its PDF.");
    }
    return invoke<AttachmentInput>("latex_capture_pdf_attachment", {
      projectPath: currentPdf.projectPath,
      pdfPath: currentPdf.path,
    });
  }, [currentPdf]);

  const openNewThread = useCallback(
    (onCreated?: () => void, handoff?: ThreadHandoff) => {
      if (daemon.projectPath)
        setNewThreadRequest({ project: daemon.projectPath, onCreated, handoff });
    },
    [daemon.projectPath],
  );

  const handleMergeThreadWorktree = async () => {
    const dir = daemon.projectPath;
    const targetBranch = gitStatus?.branch;
    if (!dir || !activeWorktreePath || !targetBranch) return;
    const checkout = { dir, workspace: activeWorktreePath, targetBranch };
    const preview = await invoke<Pick<NonNullable<typeof mergePreview>, "heads" | "diff">>(
      "git_preview_thread_worktree",
      checkout,
    );
    setMergeError("");
    setMergePreview({ ...checkout, ...preview });
  };

  const applyThreadChanges = async () => {
    if (!mergePreview || mergePending) return;
    setMergePending(true);
    setMergeError("");
    try {
      if (
        currentProjectRef.current !== mergePreview.dir ||
        Object.values(pendingSourceWritesRef.current).some(Boolean) ||
        Object.keys(failedSourceWrites).length > 0
      )
        throw new Error("Wait for project saves to finish before applying changes.");
      const { diff: _diff, ...checkout } = mergePreview;
      if (await invoke<boolean>("git_merge_thread_worktree", checkout)) {
        setMergePreview(null);
        void daemon.refreshGitStatus();
        void daemon.refreshFiles();
      }
    } catch (cause) {
      setMergeError(String(cause));
    } finally {
      setMergePending(false);
    }
  };

  const ownsActiveCopy = Boolean(
    activeWorkspaceThread &&
      !activeWorkspaceThread.archived &&
      activeWorkspaceThread.workspaceBranch === `orchestratex/${activeWorkspaceThread.id}` &&
      activeWorktreePath,
  );
  const removeThreadCopy = async () => {
    if (!ownsActiveCopy || !activeWorkspaceThread) return;
    const removed = await invoke<ThreadSummary | null>("agent_remove_worktree", {
      projectPath: activeWorkspaceThread.projectPath,
      threadId: activeWorkspaceThread.id,
    });
    if (removed) {
      setShowThreadHistory(false);
      await orchestration.refreshThreads();
      toast("Separate copy removed", "success");
    }
  };

  const handlePublishBranch = async (thread: ThreadSummary, commitMessage?: string) => {
    const dir = thread.workspacePath ?? thread.projectPath;
    if (commitMessage) await invoke("git_commit", { dir, message: commitMessage });
    const url = await invoke<string>("git_open_branch_pull_request", { dir });
    void refreshPullRequest(thread).catch(console.error);
    if (thread.workspacePath) await refreshWorktreeStatus();
    else void daemon.refreshGitStatus();
    await invoke("plugin:opener|open_url", { url });
  };

  const handleRequestPullRequest = async (thread: ThreadSummary, status: GitStatus) => {
    if (status.changes.some((change) => change.staged)) {
      setPullRequestDraft(thread);
      return;
    }
    if (status.changes.length) throw new Error("Stage changes from the Diff tab before committing");
    if (
      await invoke<boolean>("confirm_git_action", {
        action: { type: "openPullRequest", branch: status.branch },
      })
    ) {
      await handlePublishBranch(thread);
    }
  };

  const handleApplyRename = useCallback(
    async (
      node: FileNode,
      newPath: string,
      { updateReferences }: { updateReferences: boolean },
    ) => {
      const plan = renamePlanRef.current;
      const projectPath = daemon.projectPath;
      if (
        !projectPath ||
        (updateReferences &&
          (!plan ||
            plan.projectPath !== projectPath ||
            plan.oldPath !== node.path ||
            plan.newPath !== newPath))
      ) {
        throw new Error("Enter the name again to review updated references");
      }
      const updates = updateReferences ? plan?.updates : undefined;
      const movedPath = (path: string) => {
        if (pathsEqual(path, node.path)) return newPath;
        if (
          node.type === "directory" &&
          path.length > node.path.length &&
          pathsEqual(path.slice(0, node.path.length), node.path) &&
          /[/\\]/.test(path[node.path.length] ?? "")
        ) {
          return pathSync.join(newPath, path.slice(node.path.length + 1));
        }
        return path;
      };
      const affected = (path: string) =>
        movedPath(path) !== path ||
        (updates?.some((update) => pathsEqual(update.path, path)) ?? false);
      if (
        [...Object.keys(failedSourceWrites), ...Object.values(pendingSourceWritesRef.current)].some(
          (path) => path && affected(path),
        )
      ) {
        throw new Error("Wait for the affected files to finish saving and try again");
      }
      shouldIgnoreRenameChangeRef.current = affected;
      try {
        await daemon.renamePath(node.path, newPath, updates);
      } finally {
        shouldIgnoreRenameChangeRef.current = null;
      }
      if (currentProjectRef.current !== projectPath) return;
      renamePlanRef.current = null;
      const records = texFiles.flatMap((oldPath) => {
        const target = movedPath(oldPath);
        return target === oldPath ? [] : [{ oldPath, newPath: target }];
      });
      setRecentRenames((previous) => [...records, ...previous].slice(0, 200));
      const mainFile = latexSettings.settings.mainFile;
      const nextMainFile = mainFile && movedPath(mainFile);
      if (mainFile && movedPath(mainFile) !== mainFile) {
        latexSettings.setMainFile(movedPath(mainFile));
      }
      setOpenTabs((tabs) => tabs.map(movedPath));
      setSplitPane((pane) => {
        if (!pane) return pane;
        const current = pane.selectedFile;
        const after = current && updates?.find((update) => pathsEqual(update.path, current))?.after;
        const target = current && movedPath(current);
        return {
          ...pane,
          openTabs: pane.openTabs.map(movedPath),
          selectedFile: target,
          content: after ?? pane.content,
          binaryPreviewUrl:
            target && target !== current && pane.binaryPreviewUrl
              ? convertFileSrc(pathSync.join(projectPath, target), "project-asset")
              : pane.binaryPreviewUrl,
        };
      });
      const currentFile = selectedFileRef.current;
      if (currentFile && affected(currentFile)) {
        selectedFileRef.current = movedPath(currentFile);
        await handleFileSelect(selectedFileRef.current);
      }
      if (nextMainFile && records.length && hasAnyCompiler) {
        const editedAt = markSourceEdited();
        scheduleAutoCompile({
          directory: projectPath,
          mainFile: nextMainFile,
          editedAt,
          removedSource: node.path,
        });
      }
    },
    [
      daemon.projectPath,
      daemon.renamePath,
      failedSourceWrites,
      handleFileSelect,
      hasAnyCompiler,
      markSourceEdited,
      scheduleAutoCompile,
      latexSettings,
      texFiles,
    ],
  );

  const handleStageFile = useCallback(
    (path: string) => {
      if (isViewingWorktreeHistory && activeHistoryDir) {
        void invoke("git_add", { dir: activeHistoryDir, files: [path] })
          .then(() => refreshWorktreeStatus())
          .catch((error: unknown) => toast(String(error), "error"));
        return;
      }
      daemon.gitAdd([path]);
    },
    [activeHistoryDir, daemon, isViewingWorktreeHistory, refreshWorktreeStatus, toast],
  );

  const handleUnstageFile = useCallback(
    (path: string) => {
      const originalPath = activeHistoryStagedChanges.find(
        (change) => change.path === path,
      )?.originalPath;
      const files = originalPath ? [path, originalPath] : [path];
      if (isViewingWorktreeHistory && activeHistoryDir) {
        void invoke("git_unstage", { dir: activeHistoryDir, files })
          .then(() => refreshWorktreeStatus())
          .catch((error: unknown) => toast(String(error), "error"));
        return;
      }
      daemon.gitUnstage(files);
    },
    [
      activeHistoryDir,
      activeHistoryStagedChanges,
      daemon,
      isViewingWorktreeHistory,
      refreshWorktreeStatus,
      toast,
    ],
  );

  const handleGitPush = useCallback(async () => {
    const result = await daemon.gitPush();
    if (result.success) {
      toast("Changes pushed successfully", "success");
    } else {
      toast(result.error || "Failed to push changes", "error");
    }
  }, [daemon, toast]);

  const handleGitPull = useCallback(async () => {
    const result = await daemon.gitPull();
    if (result.success) {
      toast("Changes pulled successfully", "success");
    } else {
      toast(result.error || "Failed to pull changes", "error");
    }
  }, [daemon, toast]);

  const handlePublishToGitHub = useCallback(async () => {
    setGhPublishError(null);

    const status = await daemon.ghCheck();
    if (!status.installed) {
      toast("GitHub CLI (gh) is not installed. Install it from https://cli.github.com", "error");
      return;
    }

    if (!status.authenticated) {
      if (daemon.isAuthenticatingGh) {
        toast("GitHub authentication is already in progress in the terminal window.", "info");
        return;
      }

      toast(
        "Terminal opened for GitHub login. Complete prompts there (type Y when asked), then continue in browser.",
        "info",
      );
      const loginResult = await daemon.ghAuthLogin();
      if (!loginResult.success || !loginResult.authenticated) {
        toast(loginResult.error || "GitHub authentication failed", "error");
        return;
      }
      toast("Authenticated with GitHub", "success");
    }

    setShowGitHubPublishDialog(true);
  }, [daemon, toast]);

  const handleGitHubPublish = useCallback(
    async (name: string, isPrivate: boolean, description: string) => {
      setGhPublishError(null);
      const result = await daemon.ghCreateRepo(name, isPrivate, description || undefined);
      if (result.success) {
        setShowGitHubPublishDialog(false);
        toast(`Repository published: ${result.url}`, "success");
      } else {
        setGhPublishError(result.error || "Failed to create repository");
      }
    },
    [daemon, toast],
  );

  const handleAskAgentSelection = useCallback(
    (selectionText: string, filePath: string, startLine: number, endLine: number) => {
      openDockedAgentPanel();
      const loc =
        filePath && startLine > 0
          ? `${filePath}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`
          : filePath || "current file";
      const snippet = selectionText.trim();
      setAgentDraftInjection({
        id: Date.now(),
        text: "",
        contextChip: { label: loc, snippet },
      });
    },
    [openDockedAgentPanel],
  );

  const handleNewThreadFromSelection = useCallback(
    (selectionText: string, filePath: string, startLine: number, endLine: number) => {
      openNewThread(() => {
        openDockedAgentPanel();
        const loc =
          filePath && startLine > 0
            ? `${filePath}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`
            : filePath || "current file";
        setAgentDraftInjection({
          id: Date.now(),
          text: "",
          contextChip: { label: loc, snippet: selectionText.trim() },
        });
      });
    },
    [openNewThread, openDockedAgentPanel],
  );

  const handleExplainSelection = useCallback(
    (selectionText: string, filePath: string, startLine: number, endLine: number) => {
      openDockedAgentPanel();
      const loc =
        filePath && startLine > 0
          ? `${filePath}:${startLine}${endLine > startLine ? `-${endLine}` : ""}`
          : filePath || "current file";
      const snippet = selectionText.trim();
      setAgentDraftInjection({
        id: Date.now(),
        text: "Explain this selection.",
        contextChip: { label: loc, snippet },
      });
    },
    [openDockedAgentPanel],
  );

  const latestBuildLogExcerpt = useMemo(
    () =>
      latexCompiler.compileLog.length > 0
        ? latexCompiler.compileLog
            .slice(-5)
            .map((entry) => entry.line)
            .join("\n")
        : null,
    [latexCompiler.compileLog],
  );
  const handleFixDiagnosticsWithAi = useCallback(
    (diags: LatexDiagnostic[]) => {
      if (diags.length === 0 && !latestBuildLogExcerpt) {
        openBuildActivity("build-log");
        return;
      }
      if (workspaceMode === "ide") openDockedAgentPanel();
      const list = diags
        .slice(0, 12)
        .map(
          (d, i) =>
            `${i + 1}. [${d.severity}] ${d.file}${d.line > 0 ? `:${d.line}` : ""}: ${d.message}`,
        )
        .join("\n");
      const mainHint = latexSettings.settings.mainFile
        ? `Main file: ${latexSettings.settings.mainFile}\n\n`
        : "";
      setAgentDraftInjection({
        id: Date.now(),
        text: `Please review these LaTeX compilation issues:\n\n${mainHint}${list || latestBuildLogExcerpt}`,
      });
    },
    [
      latestBuildLogExcerpt,
      latexSettings.settings.mainFile,
      openBuildActivity,
      openDockedAgentPanel,
      workspaceMode,
    ],
  );

  const handleGenerateCommitMessageAI = useCallback(async () => {
    if (!activeHistoryDir) {
      toast("Please open a project first.", "error");
      return;
    }

    if (activeHistoryStagedChanges.length === 0) {
      toast("Stage files before generating commit message.", "error");
      return;
    }

    setIsGeneratingCommitMessageAI(true);

    try {
      const diffChunks: string[] = await Promise.all(
        activeHistoryStagedChanges.map((change: { path: string }) =>
          isViewingWorktreeHistory
            ? invoke<string>("git_diff", {
                dir: activeHistoryDir,
                file: change.path,
                staged: true,
              })
            : daemon.gitDiff(change.path, true),
        ),
      );
      const mergedDiff = diffChunks
        .filter((chunk: string) => chunk.trim().length > 0)
        .join("\n\n")
        .slice(0, AI_COMMIT_DIFF_LIMIT)
        .trim();

      if (!mergedDiff) {
        toast("No textual staged diff available.", "error");
        return;
      }

      const prompt = buildAiCommitPrompt(mergedDiff, "staged");
      const aiRaw = await agent.runOneShotPrompt(prompt);
      const aiMessage = sanitizeAiCommitMessage(aiRaw);

      if (!aiMessage) {
        toast("AI returned an empty commit message.", "error");
        return;
      }

      setCommitMessage(aiMessage);
      toast("AI commit draft generated.", "success");
    } catch (error) {
      console.error("Failed to generate AI commit message:", error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      toast(`AI draft failed: ${errorMessage}`, "error");
    } finally {
      setIsGeneratingCommitMessageAI(false);
    }
  }, [
    activeHistoryDir,
    activeHistoryStagedChanges,
    agent,
    daemon,
    isViewingWorktreeHistory,
    toast,
  ]);

  const handleCommit = useCallback(
    async (overrideMessage?: string): Promise<boolean> => {
      const finalMessage = (overrideMessage ?? commitMessage).trim();
      if (!finalMessage) return false;
      if (isViewingWorktreeHistory && activeHistoryDir) {
        try {
          await invoke("git_commit", { dir: activeHistoryDir, message: finalMessage });
          toast("Changes committed", "success");
          setCommitMessage("");
          await refreshWorktreeStatus();
          return true;
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error");
          return false;
        }
      }
      const result = await daemon.gitCommit(finalMessage);
      if (result.success) {
        toast("Changes committed", "success");
        setCommitMessage("");
        return true;
      }
      toast(result.error || "Failed to commit", "error");
      return false;
    },
    [
      activeHistoryDir,
      commitMessage,
      daemon,
      isViewingWorktreeHistory,
      refreshWorktreeStatus,
      toast,
    ],
  );

  const validateFileName = useCallback((name: string): string | null => {
    if (!name.trim()) {
      return "Name cannot be empty";
    }
    if (name.includes("/") || name.includes("\\")) {
      return "Name cannot contain / or \\";
    }
    if (name.startsWith(".")) {
      return "Name cannot start with .";
    }
    return null;
  }, []);

  const handleCreateConfirm = useCallback(
    async (value: string) => {
      if (!createDialog) return;
      try {
        if (createDialog.type === "file") {
          await daemon.createFile(value);
        } else {
          await daemon.createDirectory(value);
        }
        setCreateDialog(null);
      } catch (error) {
        toast(`Failed to create: ${error}`, "error");
      }
    },
    [createDialog, daemon, toast],
  );

  const handleStopCompile = useCallback(() => {
    void latexCompiler.stopCompilation();
  }, [latexCompiler]);

  const openSettings = useCallback(() => {
    setSettingsInitialTab("editor");
    setShowLatexSettings(true);
  }, []);
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const isMod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const target = e.target instanceof Element ? e.target : null;

      if (
        (isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        key === ","
      ) {
        e.preventDefault();
        openSettings();
        return;
      }

      if (isMod && !e.shiftKey && key === "k" && showCommandPalette) {
        e.preventDefault();
        closePalette();
        return;
      }
      if (target?.closest('[role="dialog"], [role="menu"], [role="listbox"]')) return;

      if (isMod && !e.shiftKey && !e.altKey && (key === "k" || key === "f")) {
        const rail = target?.closest("[data-thread-rail]");
        const search = rail?.querySelector<HTMLInputElement>("[data-thread-search]");
        if (search) {
          e.preventDefault();
          search.focus();
          search.select();
          return;
        }
      }

      if (isMod && !e.shiftKey && key === "k") {
        e.preventDefault();
        openPalette();
        return;
      }
      if (isMod && e.shiftKey && key === "m" && topBar.project) {
        e.preventDefault();
        changeWorkspaceMode(workspaceMode === "ide" ? "chat" : "ide");
        return;
      }

      if (isMod && key === "o" && !e.shiftKey) {
        e.preventDefault();
        handleOpenFolder();
        return;
      }

      if (isMod && key === "w" && !e.shiftKey) {
        e.preventDefault();
        if (selectedFile) {
          handleCloseTab(selectedFile);
        }
        return;
      }

      if (
        isMod &&
        !e.shiftKey &&
        key === "." &&
        topBar.project &&
        latexCompiler.compileStatus === "compiling"
      ) {
        e.preventDefault();
        handleStopCompile();
        return;
      }

      // Compile LaTeX: Cmd/Ctrl+Shift+B
      if (isMod && e.shiftKey && key === "b" && topBar.compile) {
        e.preventDefault();
        if (latexCompiler.compileStatus !== "compiling") void handleCompileWithDetection();
        return;
      }

      // Toggle Agent panel: Cmd/Ctrl+L
      if (isMod && !e.shiftKey && key === "l" && topBar.project) {
        e.preventDefault();
        handleToggleRightPanel();
        return;
      }

      // Toggle Sidebar: Cmd/Ctrl+\\
      if (isMod && !e.shiftKey && !e.altKey && e.key === "\\" && topBar.compile) {
        if (target?.closest(".monaco-editor, input, textarea, select, [contenteditable=true]"))
          return;
        e.preventDefault();
        toggleSidebar();
        return;
      }

      if (isMod && e.shiftKey && !e.altKey && key === "j" && topBar.surface === "chat") {
        e.preventDefault();
        toggleChatScore();
        return;
      }

      // Toggle Live PDF Preview: Cmd/Ctrl+P
      if (isMod && !e.shiftKey && key === "p" && (topBar.compile || topBar.surface === "chat")) {
        e.preventDefault();
        if (topBar.surface === "chat") toggleChatPdf();
        else togglePdfPreview();
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [
    isMac,
    openSettings,
    changeWorkspaceMode,
    closePalette,
    handleOpenFolder,
    selectedFile,
    handleCloseTab,
    handleCompileWithDetection,
    handleStopCompile,
    handleToggleRightPanel,
    latexCompiler.compileStatus,
    openPalette,
    showCommandPalette,
    toggleSidebar,
    togglePdfPreview,
    topBar.compile,
    topBar.project,
    topBar.surface,
    workspaceMode,
    toggleChatPdf,
    toggleChatScore,
  ]);

  // Escape leaves Usage & limits, returning to Home or the workspace it was opened from.
  useEffect(() => {
    if (!showUsageDashboard) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      closeUsage();
    };
    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, [closeUsage, showUsageDashboard]);

  // Automatic update checks (off by default): at launch and once a day, toast each new version once.
  const autoCheckUpdates = editorSettings.settings.autoCheckUpdates;
  const notifiedUpdateVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!autoCheckUpdates || !isTauri()) return;
    let cancelled = false;
    const run = () => {
      checkForUpdate()
        .then((result) => {
          if (cancelled || !result.updateAvailable || !result.latestVersion) return;
          if (notifiedUpdateVersionRef.current === result.latestVersion) return;
          notifiedUpdateVersionRef.current = result.latestVersion;
          toast(`OrchestraTeX ${result.latestVersion} is available`, "info", {
            action: { label: "View release", onClick: () => window.open(result.releaseUrl) },
          });
        })
        .catch(() => {
          // Automatic checks fail quietly; "Check now" in Settings reports errors.
        });
    };
    run();
    const interval = window.setInterval(run, 24 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [autoCheckUpdates, toast]);

  const handleCompileShortcut = useCallback(() => {
    if (latexCompiler.compileStatus !== "compiling") void handleCompileWithDetection();
  }, [handleCompileWithDetection, latexCompiler.compileStatus]);

  const handleEditorForwardSync = useCallback(
    (line: number, col: number) => {
      void handleForwardSync(line, col);
    },
    [handleForwardSync],
  );

  const handleToggleAutoCompile = useCallback(() => {
    latexSettings.updateSettings({
      autoCompile: !latexSettings.settings.autoCompile,
    });
  }, [latexSettings]);

  const handleToggleLive = useCallback(() => {
    void latexSettings.updateSettings({
      livePreviewByMode: {
        ...latexSettings.settings.livePreviewByMode,
        [workspaceMode]: !liveEnabled,
      },
    });
  }, [latexSettings, liveEnabled, workspaceMode]);

  const handleCleanAuxFiles = useCallback(async () => {
    const removed = await latexCompiler.cleanAuxFiles();
    toast(
      removed.length > 0
        ? `Removed ${removed.length} auxiliary file(s)`
        : "No auxiliary files to clean",
      "success",
    );
  }, [latexCompiler, toast]);

  const handleLivePreviewForwardSync = useCallback(() => {
    void handleForwardSync();
  }, [handleForwardSync]);

  const handleJumpToDiagnostic = useCallback(
    (diag: LatexDiagnostic) => {
      const target = diag.file.replace(/^\.\//, "");
      void handleFileSelect(target).then(() => {
        if (diag.line > 0) setPendingGoToLine(diag.line);
      });
    },
    [handleFileSelect, setPendingGoToLine],
  );

  const handleCloseLivePreview = useCallback(() => {
    void closeProposal();
    setShowLivePreview(false);
  }, [closeProposal]);
  const handleOutlineJumpToLine = useCallback(
    (line: number) => setPendingGoToLine(line),
    [setPendingGoToLine],
  );
  const handleOutlineOpenInputFile = useCallback(
    (relPath: string) => {
      void handleFileSelect(relPath);
    },
    [handleFileSelect],
  );
  const handleAgentDraftConsumed = useCallback(() => setAgentDraftInjection(null), []);
  const handleAgentFileClick = useCallback(
    (path: string) => {
      void handleFileSelect(path);
    },
    [handleFileSelect],
  );
  const handleAgentRunTerminalCommand = useCallback(
    (cmd: string) => {
      setWorkspaceView("write");
      openBuildActivity("terminal");
      setPendingTerminalCommand({ id: Date.now(), command: cmd });
    },
    [openBuildActivity],
  );
  const handleOpenAgentSettings = useCallback(() => {
    setSettingsInitialTab("agents");
    setShowLatexSettings(true);
  }, []);
  const handleCloseRightPanel = useCallback(() => setShowRightPanel(false), []);
  const handleCloseAgentsView = useCallback(() => setWorkspaceView("write"), []);
  const handleAgentsWorkspaceFileClick = useCallback(
    (path: string) => {
      setWorkspaceView("write");
      handleAgentFileClick(path);
    },
    [handleAgentFileClick],
  );
  const handleSwitchDockedToPdf = useCallback(() => {
    setShowRightPanel(false);
    setShowLivePreview(true);
  }, []);
  const handleDockAgentInWrite = useCallback(() => {
    setWorkspaceView("write");
    openDockedAgentPanel();
  }, [openDockedAgentPanel]);
  const handleOpenAgentsWorkspace = useCallback(() => {
    setShowHomeWorkspace(false);
    setShowUsageDashboard(false);
    setWorkspaceView("agents");
    void ensureProviders();
  }, [ensureProviders]);
  const handleResetAgentBoundary = useCallback(() => {
    void agent.refreshProviders();
  }, [agent]);

  const activeFileDiagnostics = useMemo(() => {
    if (!selectedFile || latexCompiler.diagnostics.length === 0) return [];
    const normSelected = selectedFile.replace(/\\/g, "/");
    const baseSelected = pathSync.basename(normSelected);
    return latexCompiler.diagnostics.filter((d) => {
      const df = d.file.replace(/\\/g, "/").replace(/^\.\//, "");
      return df === normSelected || df === baseSelected || normSelected.endsWith(`/${df}`);
    });
  }, [latexCompiler.diagnostics, selectedFile]);

  const isShowingGitDiff =
    editorViewMode === "git-diff" && !!gitDiffPreview && selectedFile === gitDiffPreview.path;

  const gitDiffContent = gitDiffPreview?.content;
  const parsedGitDiff = useMemo(() => {
    if (!gitDiffContent) return null;
    return parseUnifiedDiffContent(gitDiffContent);
  }, [gitDiffContent]);

  const historyDiffContent = historyDiffPreview?.content;
  const parsedHistoryDiff = useMemo(() => {
    if (!historyDiffContent) return null;
    return parseUnifiedDiffContent(historyDiffContent);
  }, [historyDiffContent]);

  const renderGitDiffContent = (
    preview: GitDiffPreviewState,
    parsed: ReturnType<typeof parseUnifiedDiffContent> | null,
  ) => {
    if (preview.isLoading) {
      return <EditorSkeleton className="h-full" />;
    }
    if (preview.error) {
      return (
        <div className="h-full flex items-center justify-center px-6 text-sm text-muted">
          Failed to load diff: {preview.error}
        </div>
      );
    }
    if (parsed?.isBinary) {
      return (
        <div className="h-full flex items-center justify-center px-6 text-sm text-muted">
          Binary file diff is not previewable in editor.
        </div>
      );
    }
    if (!preview.content.trim()) {
      return (
        <div className="h-full flex items-center justify-center px-6 text-sm text-muted">
          No textual diff available for this file.
        </div>
      );
    }
    if (parsed?.hasRenderableHunks) {
      return (
        <GitMonacoDiffEditor
          original={parsed.original}
          modified={parsed.modified}
          filePath={preview.path}
          editorSettings={editorSettings.settings}
          className="h-full"
        />
      );
    }
    return (
      <MonacoEditor
        onToggleSidebar={toggleSidebar}
        content={preview.content}
        readOnly
        onContentChange={() => {}}
        language="diff"
        editorSettings={editorSettings.settings}
        editorTheme={editorSettings.editorTheme}
        className="h-full"
      />
    );
  };

  const currentCommentFile =
    selectedFile && daemon.projectPath
      ? (projectRelativePath(daemon.projectPath, selectedFile) ?? selectedFile)
      : selectedFile;
  const currentComments = comments
    .filter((comment) => comment.file === currentCommentFile)
    .map((comment) => ({ comment, range: reanchor(comment, fileContent) }));
  const addEditorComment = (range: CommentRange) => {
    if (!commentRegistry || !currentCommentFile || !isCommentSource(currentCommentFile)) return;
    if (pdfPlacement?.registry === commentRegistry) {
      void commentRegistry
        .placePdf(pdfPlacement.id, currentCommentFile, fileContent, range)
        .then(() => {
          if (commentRegistryRef.current !== commentRegistry) return;
          if (pdfPlacement.returnToChat) setWorkspaceMode("chat");
          setPdfPlacement(null);
          setShowComments(true);
          setFocusedComment((prior) => ({
            id: pdfPlacement.id,
            request: (prior?.request ?? 0) + 1,
          }));
        })
        .catch(reportCommentError);
      return;
    }
    setCommentBody("");
    setCommentDraft({ file: currentCommentFile, text: fileContent, range });
  };

  const commentDispatchingRef = useRef(false);
  const dispatchComments = async (items: ReviewComment[]) => {
    const thread = agent.activeThread;
    const projectPath = daemon.projectPath;
    if (
      !commentRegistry ||
      !projectPath ||
      commentDispatchingRef.current ||
      !thread ||
      thread.summary.status === "running" ||
      thread.summary.status === "waiting_input" ||
      agent.sending
    ) {
      toast("Select an idle chat thread before sending comments.", "info");
      return;
    }
    commentDispatchingRef.current = true;
    try {
      await commentRegistry.reload();
      const activeItems = reconcileDispatchComments(items, commentRegistry.list());
      if (!activeItems.length) {
        if (items.length) toast("Selected comments are no longer available.", "info");
        return;
      }
      const { sources, missing } = await loadCommentSources(activeItems, (file) =>
        readReviewFile(projectPath, file, thread.summary.id),
      );
      if (missing.length)
        toast(`Warning: skipped comments for missing files: ${missing.join(", ")}`, "info");
      if (!sources.length) return;
      const prompt = buildCommentPrompt(sources);
      const messageId = crypto.randomUUID();
      const threadId = thread.summary.id;
      await commentTurns.begin(
        messageId,
        threadId,
        sources.map(({ comment }) => comment.id),
      );
      try {
        await agent.sendMessage(prompt, [], {
          targetThreadId: threadId,
          requireIdle: true,
          reviewMessageId: messageId,
        });
      } catch (error) {
        commentTurns.complete({ projectPath, threadId, messageId, succeeded: false });
        throw error;
      }
    } catch (error) {
      toast(`Could not send comments: ${String(error)}`, "error");
    } finally {
      commentDispatchingRef.current = false;
    }
  };

  const commentToggle = commentRegistry && (
    <button
      type="button"
      className="btn btn-ghost btn-sm whitespace-nowrap"
      aria-expanded={showComments}
      onClick={() => setShowComments((open) => !open)}
    >
      Comments ({comments.filter((comment) => comment.status === "open").length})
    </button>
  );
  const commentControls = (
    <>
      {pdfImport && pdfImport === commentRegistry && daemon.projectPath && (
        <PdfReviewImportDialog
          projectPath={daemon.projectPath}
          files={daemon.files}
          registry={pdfImport}
          onClose={() => setPdfImport(null)}
        />
      )}
      {pdfPlacement && pdfPlacement.registry === commentRegistry && (
        <div className="flex flex-wrap items-center gap-x-2 px-3 py-1 text-xs text-muted">
          <span>Select source text, then right-click and choose Add comment.</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm whitespace-nowrap"
            onClick={() => {
              if (pdfPlacement.returnToChat) setWorkspaceMode("chat");
              setPdfPlacement(null);
              setShowComments(true);
            }}
          >
            Cancel placement
          </button>
        </div>
      )}
      {showComments && commentRegistry && (
        <button
          type="button"
          className="btn-ghost px-2 py-1 text-xs"
          onClick={() => {
            void commentRegistry
              .reviewDisk()
              .then((raw) => {
                if (commentRegistryRef.current === commentRegistry)
                  setCommentReview({ registry: commentRegistry, raw });
              })
              .catch(reportCommentError);
          }}
        >
          Review comments file
        </button>
      )}
      {commentReview && commentReview.registry === commentRegistry && (
        <div className="space-y-2 bg-panel p-2 text-xs">
          <textarea
            aria-label="Comments file contents"
            className="w-full h-40 bg-subtle font-mono"
            readOnly
            value={commentReview.raw ?? "The comments file was removed."}
          />
          <button
            type="button"
            className="btn-secondary px-2 py-1"
            onClick={() => {
              void commentReview.registry
                .acceptReviewed(commentReview.raw)
                .then(() => setCommentReview(null))
                .catch(reportCommentError);
            }}
          >
            Accept comments file
          </button>
          <button
            type="button"
            className="btn-ghost px-2 py-1"
            onClick={() => setCommentReview(null)}
          >
            Cancel
          </button>
        </div>
      )}
      {commentDraft && commentRegistry && (
        <form
          className="absolute z-40 right-3 top-10 w-72 rounded-lg border border-border bg-panel p-3 shadow-lg space-y-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!commentBody.trim()) return;
            void commentRegistry
              .add({
                file: commentDraft.file,
                range: commentDraft.range,
                ...createAnchor(commentDraft.text, commentDraft.range),
                body: commentBody.trim(),
                author: "you",
              })
              .then(() => {
                setCommentDraft(null);
                setShowComments(true);
              })
              .catch(reportCommentError);
          }}
        >
          <label className="block text-sm font-medium" htmlFor="comment-body">
            Add comment
          </label>
          <textarea
            id="comment-body"
            value={commentBody}
            onChange={(event) => setCommentBody(event.target.value)}
            className="w-full rounded border border-border bg-background p-2 text-sm"
            rows={4}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn-secondary px-2 py-1 text-xs"
              onClick={() => setCommentDraft(null)}
            >
              Cancel
            </button>
            <button type="submit" className="btn-primary px-2 py-1 text-xs">
              Add comment
            </button>
          </div>
        </form>
      )}
      {showComments && commentRegistry && daemon.projectPath && (
        <CommentsPanel
          registry={commentRegistry}
          comments={comments}
          projectPath={daemon.projectPath}
          focusedComment={focusedComment}
          activeFile={currentCommentFile}
          activeText={fileContent}
          readFile={daemon.readFile}
          onJump={(file, line) => {
            setWorkspaceView("write");
            void handleFileSelect(file).then(() => setPendingGoToLine(line));
          }}
          onClose={() => setShowComments(false)}
          onImportPdf={() => setPdfImport(commentRegistry)}
          onPlacePdf={(id) => {
            setPdfPlacement({
              registry: commentRegistry,
              id,
              returnToChat: workspaceMode === "chat",
            });
            setVisualMode(false);
            if (workspaceMode === "chat") setWorkspaceMode("ide");
            setWorkspaceView("write");
            setShowComments(false);
          }}
          onError={reportCommentError}
          onAddress={workspaceMode === "chat" ? (items) => void dispatchComments(items) : undefined}
          dispatchDisabled={
            !agent.activeThread ||
            agent.sending ||
            agent.activeThread.summary.status === "running" ||
            agent.activeThread.summary.status === "waiting_input"
          }
        />
      )}
    </>
  );

  const primaryEditorSurface = useRef<HTMLDivElement>(null);
  const lastEditorFocus = useRef<HTMLElement | null>(null);
  const returnToEditor = useCallback(() => {
    const surface = primaryEditorSurface.current;
    const previous = lastEditorFocus.current;
    const editor =
      previous && surface?.contains(previous)
        ? previous
        : surface?.querySelector<HTMLElement>(
            ".monaco-editor textarea, [data-testid=visual-latex-editor] textarea, [data-testid=visual-latex-editor] input",
          );
    editor?.focus({ preventScroll: true });
    return Boolean(editor && document.activeElement === editor);
  }, []);
  const quickInsertFiles = useMemo(() => {
    const root = daemon.projectPath ?? "";
    const main = latexSettings.settings.mainFile;
    const mainFile = main ? (projectRelativePath(root, main) ?? main) : null;
    return {
      mainFile,
      bibFiles: collectRelativeFilesByExt(daemon.files, root, /\.bib$/i),
      images: filterFigureFiles(
        collectRelativeFilesByExt(daemon.files, root, /\.(?:png|jpe?g|pdf|eps)$/i),
        collectRelativeFilesByExt(daemon.files, root, /\.(?:tex|synctex\.gz)$/i),
        mainFile,
      ),
    };
  }, [daemon.files, daemon.projectPath, latexSettings.settings.mainFile]);
  const activeAttributedEdits = useMemo(
    () =>
      attributedEdits.filter(
        (edit) =>
          edit.status !== "rejected" &&
          edit.filePath === selectedFile &&
          edit.after === fileContent,
      ),
    [attributedEdits, fileContent, selectedFile],
  );
  const consumeSnippet = useCallback((id: number) => {
    setPendingSnippet((current) => (current?.id === id ? null : current));
  }, []);
  const addGraphicx = useCallback(() => {
    const main = latexSettings.settings.mainFile;
    if (
      !main ||
      !selectedFile ||
      !daemon.projectPath ||
      !pathsEqual(
        projectRelativePath(daemon.projectPath, main) ?? main,
        projectRelativePath(daemon.projectPath, selectedFile) ?? selectedFile,
      )
    ) {
      if (main) void handleFileSelect(main);
      toast("Open the main file to add graphicx, then choose Add graphicx again.", "info");
      return;
    }
    const marker = documentStart(fileContent);
    if (marker < 0) {
      toast("Could not find the document preamble.", "error");
      return;
    }
    setVisualMode(false);
    snippetCounterRef.current += 1;
    setPendingSnippet({
      id: snippetCounterRef.current,
      filePath: selectedFile,
      before: "",
      after: "",
      addGraphicx: true,
    });
  }, [
    daemon.projectPath,
    fileContent,
    handleFileSelect,
    latexSettings.settings.mainFile,
    selectedFile,
    toast,
  ]);
  const primaryEditorPaneContent = (
    <div className="relative h-full min-h-0 flex flex-col overflow-hidden">
      {workspaceMode !== "chat" && (
        <>
          {commentToggle && (
            <div className="flex justify-end border-b border-border bg-panel px-2 py-1">
              {commentToggle}
            </div>
          )}
          {commentControls}
        </>
      )}
      {selectedFile && (
        <TabBar
          tabs={editorTabs}
          activeTab={selectedFile}
          onTabSelect={handleFileSelect}
          onTabClose={handleCloseTab}
          onTabReorder={handleReorderTabs}
          onTabDragMove={handleEditorTabDragMove}
          onTabDragEnd={handleEditorTabDragEnd}
          onCloseOthers={handleCloseOtherTabs}
          onCloseToLeft={handleCloseTabsToLeft}
          onCloseToRight={handleCloseTabsToRight}
          onCloseAll={handleCloseAllTabs}
          variant="editor"
        />
      )}

      {selectedFile && /\.tex$/i.test(selectedFile) && !isShowingGitDiff && !binaryPreviewUrl && (
        <div className="@container relative h-[34px] px-2 border-b border-border/70 flex items-center gap-1 bg-panel shrink-0">
          <fieldset
            aria-label="Editing mode"
            className="inline-flex bg-sunken rounded-[7px] p-0.5 border-0"
          >
            <button
              type="button"
              className={`px-2.5 py-0.5 rounded-[5px] text-[12px] transition-colors ${
                !visualMode
                  ? "bg-panel text-foreground-strong font-medium ring-1 ring-border"
                  : "text-muted hover:text-foreground"
              }`}
              aria-pressed={!visualMode}
              onClick={() => setVisualMode(false)}
            >
              Code
            </button>
            <button
              type="button"
              className={`px-2.5 py-0.5 rounded-[5px] text-[12px] transition-colors ${
                visualMode
                  ? "bg-panel text-foreground-strong font-medium ring-1 ring-border"
                  : "text-muted hover:text-foreground"
              }`}
              aria-pressed={visualMode}
              onClick={() => setVisualMode(true)}
            >
              Visual
            </button>
          </fieldset>
          <span className="w-px h-4 bg-border mx-1 shrink-0" aria-hidden="true" />
          <button
            type="button"
            aria-label="Bold"
            onClick={() => triggerLatexSnippet("\\textbf{", "}", "text")}
            className="h-6 min-w-6 px-1.5 rounded-[5px] text-[13px] font-bold text-foreground hover:bg-subtle transition-colors"
          >
            B
          </button>
          <button
            type="button"
            aria-label="Italic"
            onClick={() => triggerLatexSnippet("\\textit{", "}", "text")}
            className="h-6 min-w-6 px-1.5 rounded-[5px] text-[14px] italic font-serif text-foreground hover:bg-subtle transition-colors"
          >
            I
          </button>
          <QuickInsert
            bibEntries={bibEntries}
            {...quickInsertFiles}
            labels={texLabels}
            onReturnFocus={returnToEditor}
            preamble={mainPreamble}
            onInsert={triggerLatexSnippet}
            onAddGraphicx={addGraphicx}
          />
          <span className="ml-auto font-mono text-[11.5px] text-muted truncate">
            {(
              (daemon.projectPath ? projectRelativePath(daemon.projectPath, selectedFile) : null) ??
              selectedFile
            )
              .split("/")
              .join(" / ")}
          </span>
        </div>
      )}
      {selectedFile ? (
        isShowingGitDiff ? (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="border-b border-border bg-accent-hover px-3 py-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-medium truncate">{gitDiffPreview.path}</div>
                <div className="text-xs text-muted flex items-center gap-2">
                  <span>{gitDiffPreview.staged ? "Staged changes" : "Working tree changes"}</span>
                  {parsedGitDiff?.hasRenderableHunks && (
                    <span>
                      +{parsedGitDiff.added} / -{parsedGitDiff.removed}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    void loadGitDiffPreview(gitDiffPreview.path, gitDiffPreview.staged)
                  }
                  className="btn btn-sm btn-secondary"
                >
                  Refresh Diff
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void handleFileSelect(gitDiffPreview.path);
                  }}
                  className="btn btn-sm btn-secondary"
                >
                  Open File
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0">
              {renderGitDiffContent(gitDiffPreview, parsedGitDiff)}
            </div>
          </div>
        ) : binaryPreviewUrl ? (
          <div className="flex-1 flex flex-col bg-accent-hover overflow-hidden">
            {getFileType(selectedFile) === "image" ? (
              <div className="flex-1 flex items-center justify-center overflow-auto p-4">
                <Image
                  unoptimized
                  src={binaryPreviewUrl}
                  alt={selectedFile}
                  width={1200}
                  height={900}
                  className="max-w-full max-h-full object-contain"
                />
              </div>
            ) : getFileType(selectedFile) === "pdf" ? (
              <PdfViewer
                src={binaryPreviewUrl}
                refreshKey={pdfRefreshKey}
                onSynctexClick={handleSynctexClick}
              />
            ) : (
              <div className="flex-1 flex items-center justify-center overflow-auto p-4">
                <iframe
                  key={pdfRefreshKey}
                  src={binaryPreviewUrl}
                  sandbox=""
                  className="w-full h-full border-0"
                  title={`File: ${selectedFile}`}
                />
              </div>
            )}
          </div>
        ) : isLoadingFile ? (
          <EditorSkeleton className="flex-1 min-h-0" />
        ) : (
          <motion.div
            key={selectedFile}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.15, ease: "easeOut" }}
            className="flex-1 min-h-0"
          >
            <EditorErrorBoundary>
              <div
                ref={primaryEditorSurface}
                className="h-full"
                onFocusCapture={(event) => {
                  if (
                    event.target instanceof HTMLTextAreaElement ||
                    event.target instanceof HTMLInputElement
                  )
                    lastEditorFocus.current = event.target;
                }}
              >
                {visualMode && /\.tex$/i.test(selectedFile) ? (
                  <VisualEditor
                    value={fileContent}
                    onChange={handleContentChange}
                    filePath={selectedFile}
                    className="h-full"
                  />
                ) : (
                  <MonacoEditor
                    onToggleSidebar={toggleSidebar}
                    content={fileContent}
                    comments={currentComments}
                    onAddComment={addEditorComment}
                    readOnly={false}
                    onContentChange={handleContentChange}
                    language={getFileLanguage(selectedFile)}
                    filePath={selectedFile}
                    attributedEdits={activeAttributedEdits}
                    onKeepEdit={keepAttributedEdit}
                    onUndoEdit={undoAttributedEdit}
                    diagnostics={activeFileDiagnostics}
                    bibEntries={bibEntries}
                    texLabels={texLabels}
                    onCompileShortcut={handleCompileShortcut}
                    onForwardSync={handleEditorForwardSync}
                    onAskAgent={handleAskAgentSelection}
                    onNewThreadFromSelection={handleNewThreadFromSelection}
                    onExplainSelection={handleExplainSelection}
                    activeProviderId={
                      agent.activeProviderStatus?.id ?? agentSettings.settings.defaultProvider
                    }
                    activeProviderName={shortProviderName(
                      agent.activeProviderStatus?.id ?? agentSettings.settings.defaultProvider,
                    )}
                    onCursorChange={setCursorPosition}
                    editorSettings={editorSettings.settings}
                    editorTheme={editorSettings.editorTheme}
                    goToLine={pendingGoToLine}
                    pendingSnippet={pendingSnippet}
                    onSnippetConsumed={consumeSnippet}
                    className="h-full"
                  />
                )}
              </div>
            </EditorErrorBoundary>
          </motion.div>
        )
      ) : (
        <div className="flex-1 min-h-0 flex items-center justify-center px-6 text-sm text-muted bg-accent-hover">
          Drop a tab here to open this panel.
        </div>
      )}
    </div>
  );

  const editorPanelItems: DockviewPanelItem[] = [];
  if (selectedFile || openTabs.length > 0) {
    editorPanelItems.push({
      id: "editor-primary",
      title: selectedFile ? pathSync.basename(selectedFile) : "Editor",
      content: primaryEditorPaneContent,
      inactive: false,
    });
  }
  if (splitPane) {
    editorPanelItems.push({
      id: `editor-split-${splitPane.side}`,
      title: splitPane.selectedFile ? pathSync.basename(splitPane.selectedFile) : "Split",
      content: renderSplitPane(splitPane.side),
      inactive: false,
      position: {
        referencePanel: "editor-primary",
        direction: splitPane.side,
      },
    });
  }

  const allRelativeFiles = useMemo(
    () => flattenFileNodes(daemon.files, daemon.projectPath),
    [daemon.files, daemon.projectPath],
  );

  const effectiveRightPanelWidth = effectiveResizeRightWidth;
  const minRightWidth = showLivePreviewEffective ? 330 : Math.min(380, maxDockedWidth);
  const maxRightWidth = showLivePreviewEffective ? 360 : maxDockedWidth;
  const isHomeVisible = topBar.surface === "home";
  const activateWorkspaceTab = (view: (typeof WORKSPACE_VIEWS)[number]) => {
    setShowHomeWorkspace(false);
    setShowUsageDashboard(false);
    setWorkspaceView(view);
    if (view === "agents") void ensureProviders();
  };

  const headerLayout = titleBarLayout(macTrafficLightInset, windowChrome !== "native");
  const mod = isMac ? "⌘" : "Ctrl+";
  const modShift = isMac ? "⌘⇧" : "Ctrl+Shift+";
  const compiling = latexCompiler.compileStatus === "compiling";
  const titleIconClass =
    "inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-foreground hover:bg-subtle focus-visible:outline-2 focus-visible:outline-accent";
  const workspaceLabels = { write: "Write", agents: "Agents", history: "History" };
  const goHome = () => {
    setShowHomeWorkspace(true);
    requestAnimationFrame(() => document.getElementById("home-heading")?.focus());
  };
  const exportPdf = () => {
    const sourcePath = latexCompiler.pdfPath;
    if (!sourcePath) {
      toast("Compile the document before exporting PDF", "info");
      return;
    }
    void invoke<boolean>("export_project_pdf", { sourcePath })
      .then((exported) => {
        if (exported) toast("Exported PDF", "success");
      })
      .catch(() => toast("Failed to export PDF", "error"));
  };
  const canPublish = topBar.project && !gitStatus?.remote && !isViewingWorktreeHistory;
  const publish = () => void handlePublishToGitHub();
  const openActivityThread = (thread: ThreadSummary) => {
    void handleOpenOrchestrationThread(thread).catch(() => toast("Could not open thread", "error"));
  };
  const rankedThreads = [...projectThreads].sort((a, b) => {
    const priority = (thread: ThreadSummary) =>
      thread.status === "waiting_input" ? 0 : thread.status === "running" ? 1 : 2;
    return priority(a) - priority(b) || b.updatedAt - a.updatedAt;
  });
  const waitingThread = rankedThreads.find((thread) => thread.status === "waiting_input");
  const activityLabel =
    [
      waitingThreads ? `${waitingThreads} waiting` : "",
      runningThreads ? `${runningThreads} running` : "",
    ]
      .filter(Boolean)
      .join(" · ") || "Agents idle";
  const activityItems: ToolbarMenuItem[] = [
    ...(waitingThread
      ? [
          {
            id: "waiting",
            label: "Open waiting thread",
            onSelect: () => openActivityThread(waitingThread),
          },
        ]
      : []),
    ...rankedThreads.map((thread) => ({
      id: thread.id,
      label: thread.title,
      detail:
        thread.status === "waiting_input"
          ? "Waiting"
          : thread.status === "running"
            ? "Running"
            : undefined,
      icon: <ProviderIcon providerId={thread.providerId} className="size-4 shrink-0" />,
      onSelect: () => openActivityThread(thread),
    })),
    {
      id: "show-agents",
      label: workspaceMode === "ide" ? "Show Agents" : "Show threads",
      onSelect: () => {
        if (workspaceMode === "ide") activateWorkspaceTab("agents");
        else {
          setShowChatThreads(true);
          setCompactChatPane("threads");
          requestAnimationFrame(() => document.getElementById("chat-project-threads")?.focus());
        }
      },
    },
  ];
  const toggleBuildActivity = () => setBuildActivityCollapsed((prev) => !prev);
  const toggleChatThreads = () => {
    if (compactAgents) setCompactChatPane((pane) => (pane === "threads" ? null : "threads"));
    else setShowChatThreads((visible) => !(visible ?? true));
  };
  const layoutItems: ToolbarMenuItem[] = [
    {
      id: "sidebar",
      label: showSidebar ? "Minimize sidebar" : "Expand sidebar",
      detail: `${mod}\\`,
      onSelect: toggleSidebar,
    },
    {
      id: "build-activity",
      label: buildActivityCollapsed ? "Show build activity" : "Hide build activity",
      onSelect: toggleBuildActivity,
    },
    {
      id: "pdf",
      label: showLivePreviewEffective ? "Hide PDF" : "Show PDF",
      detail: `${mod}P`,
      onSelect: togglePdfPreview,
    },
  ];
  const moreItems: ToolbarMenuItem[] = [
    { id: "palette", label: "Command palette", detail: `${mod}K`, onSelect: openPalette },
    ...(showUsageDashboard
      ? []
      : [{ id: "usage", label: "Usage & limits", onSelect: handleOpenUsageDashboard }]),
    ...(topBar.project ? [{ id: "export", label: "Export PDF…", onSelect: exportPdf }] : []),
    ...(canPublish ? [{ id: "publish", label: "Publish to GitHub…", onSelect: publish }] : []),
  ];
  const paletteActions: Omit<CommandPaletteItem, "group">[] = [
    { id: "act:settings", title: "Open settings", onSelect: openSettings },
    { id: "act:palette", title: "Choose theme", onSelect: () => setShowThemePicker(true) },
    ...THEMES.map(({ value, label }) => ({
      id: `theme:${value}`,
      title: `Set theme to ${label}`,
      onSelect: () => setTheme(value),
    })),
    { id: "open-folder", title: "Open folder", shortcut: `${mod}O`, onSelect: handleOpenFolder },
    ...recentProjects.projects.map((project) => ({
      id: `project:${project.path}`,
      title: project.name || pathSync.basename(project.path),
      subtitle: project.path,
      onSelect: () => void handleOpenRecentProject(project.path),
    })),
    ...(showUsageDashboard
      ? [
          { id: "close-usage", title: "Close usage", shortcut: "Esc", onSelect: closeUsage },
          ...(usageActions && !usageActions.loading
            ? [{ id: "refresh-usage", title: "Refresh usage", onSelect: usageActions.onRefresh }]
            : []),
          ...(usageActions?.canExport
            ? [
                {
                  id: "export-usage",
                  title: "Export usage CSV",
                  onSelect: usageActions.onExportCsv,
                },
              ]
            : []),
        ]
      : [{ id: "usage", title: "Open usage and limits", onSelect: handleOpenUsageDashboard }]),
    ...(topBar.project
      ? [
          { id: "home", title: "Go home", onSelect: goHome },
          {
            id: "switch-project",
            title: "Switch project",
            onSelect: () => setShowProjectMenu(true),
          },
          { id: "ide", title: "Switch to IDE", onSelect: () => changeWorkspaceMode("ide") },
          { id: "chat", title: "Switch to Chat", onSelect: () => changeWorkspaceMode("chat") },
          {
            id: "activity",
            title: "Show agent activity",
            onSelect: () => setShowActivityMenu(true),
          },
          ...rankedThreads.map((thread) => ({
            id: `thread:${thread.id}`,
            title: thread.title,
            subtitle: formatProviderDisplayName(thread.providerId),
            onSelect: () => openActivityThread(thread),
          })),
          ...(waitingThread
            ? [
                {
                  id: "waiting",
                  title: "Open waiting thread",
                  onSelect: () => openActivityThread(waitingThread),
                },
              ]
            : []),
          { id: "export", title: "Export PDF", onSelect: exportPdf },
          ...(canPublish ? [{ id: "publish", title: "Publish to GitHub", onSelect: publish }] : []),
          {
            id: "git-status",
            title: "Show project Git status",
            onSelect: () => {
              changeWorkspaceMode("ide");
              setShowThreadHistory(false);
              activateWorkspaceTab("history");
            },
          },
          {
            id: "act:agent",
            title: "Toggle agent panel",
            shortcut: `${mod}L`,
            onSelect: handleToggleRightPanel,
          },
        ]
      : []),
    ...(topBar.surface === "chat"
      ? [{ id: "toggle-chat-threads", title: "Toggle chat threads", onSelect: toggleChatThreads }]
      : []),
    ...(topBar.tabs
      ? WORKSPACE_VIEWS.map((view) => ({
          id: view,
          title: `Show ${workspaceLabels[view]}`,
          onSelect: () => activateWorkspaceTab(view),
        }))
      : []),
    ...(topBar.compile
      ? [
          {
            id: "act:compile",
            title: compiling ? "Stop compilation" : "Compile LaTeX PDF",
            shortcut: compiling ? `${mod}.` : `${modShift}B`,
            onSelect: compiling ? handleStopCompile : handleCompileShortcut,
          },
          {
            id: "act:sidebar",
            title: "Toggle sidebar",
            shortcut: `${mod}\\`,
            onSelect: toggleSidebar,
          },
          { id: "build-activity", title: "Toggle build activity", onSelect: toggleBuildActivity },
          { id: "act:terminal", title: "Toggle terminal", onSelect: toggleTerminal },
        ]
      : []),
    ...(topBar.compile || topBar.surface === "chat"
      ? [
          {
            id: "act:pdf",
            title: "Toggle PDF preview",
            shortcut: `${mod}P`,
            onSelect: topBar.compile ? togglePdfPreview : toggleChatPdf,
          },
        ]
      : []),
  ];

  return (
    <div className="h-dvh flex flex-col bg-bg text-foreground">
      <header
        data-tauri-drag-region
        className="relative z-30 grid h-11 shrink-0 items-center bg-bg select-none"
        style={{ gridTemplateColumns: headerLayout.gridTemplateColumns }}
      >
        <div
          data-tauri-drag-region
          className="flex min-w-0 items-center gap-2"
          style={{ paddingLeft: headerLayout.leftInset }}
        >
          {topBar.surface === "usage" && (
            <button type="button" className={titleIconClass} onClick={closeUsage} aria-label="Back">
              <ArrowLeftIcon className="size-4" aria-hidden="true" />
            </button>
          )}
          {topBar.project && daemon.projectPath && (
            <>
              <button
                type="button"
                className={titleIconClass}
                onClick={goHome}
                aria-label="Home"
                title="Home"
              >
                <HouseIcon className="size-4" aria-hidden="true" />
              </button>
              <ProjectSwitcher
                projectPath={daemon.projectPath}
                recentProjects={recentProjects.projects}
                onSelectProject={(path) => void handleOpenRecentProject(path)}
                onOpenFolder={handleOpenFolder}
                open={showProjectMenu}
                onOpenChange={setShowProjectMenu}
              />
              <fieldset
                aria-label="Workspace mode"
                className="inline-flex h-8 shrink-0 items-center rounded-lg bg-sunken p-0.5"
              >
                {(["ide", "chat"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={workspaceMode === mode}
                    title={`Switch mode (${modShift}M)`}
                    onClick={() => changeWorkspaceMode(mode)}
                    className={`h-7 rounded-md px-2.5 text-xs font-medium ${workspaceMode === mode ? "bg-panel text-foreground-strong shadow-xs" : "text-muted hover:text-foreground"}`}
                  >
                    {mode === "ide" ? "IDE" : "Chat"}
                  </button>
                ))}
              </fieldset>
            </>
          )}
        </div>
        <div data-tauri-drag-region className="h-full" aria-hidden="true" />
        <div
          data-tauri-drag-region
          className="flex min-w-0 items-center justify-end gap-1 self-stretch"
          style={{ paddingRight: headerLayout.rightInset }}
        >
          {topBar.project && (
            <ToolbarMenu
              label={`Agent activity · ${activityLabel}`}
              className="min-w-0"
              open={showActivityMenu}
              onOpenChange={setShowActivityMenu}
              trigger={
                <>
                  <span
                    className={`size-2 shrink-0 rounded-full ${waitingThreads ? "bg-warn" : runningThreads ? "bg-success" : "bg-muted-foreground"}`}
                    aria-hidden="true"
                  />
                  <span role="status" className="min-w-0 truncate tabular-nums">
                    {activityLabel}
                  </span>
                </>
              }
              items={activityItems}
            />
          )}
          {topBar.compile && (
            <button
              type="button"
              onClick={compiling ? handleStopCompile : handleCompileShortcut}
              className="btn btn-solid h-8 shrink-0 whitespace-nowrap"
              title={compiling ? "Stop compilation" : `Compile LaTeX PDF (${modShift}B)`}
            >
              {compiling ? "Compiling…" : "Compile"}
            </button>
          )}
          <button
            type="button"
            className={titleIconClass}
            onClick={openSettings}
            aria-label="Settings"
            aria-keyshortcuts={isMac ? "Meta+," : "Control+,"}
            title={`Settings (${mod},)`}
          >
            <GearIcon className="size-4" aria-hidden="true" />
          </button>
          <ThemePicker open={showThemePicker} onOpenChange={setShowThemePicker} />
          <div className="relative shrink-0" ref={moreRef}>
            <ToolbarMenu
              label="More"
              trigger={
                <DotsThreeIcon className="size-5 shrink-0" weight="bold" aria-hidden="true" />
              }
              triggerClassName="justify-center w-8 px-0"
              open={showMoreMenu}
              onOpenChange={setShowMoreMenu}
              items={moreItems}
            />
          </div>
          {windowChrome !== "native" && <WindowControls chrome={windowChrome} />}
        </div>
      </header>

      {newThreadRequest && newThreadRequest.project === daemon.projectPath && (
        <NewThreadDialog
          projectPath={newThreadRequest.project}
          onClose={() => setNewThreadRequest(null)}
          handoff={newThreadRequest.handoff}
          onCreate={async (separateCopy, attachments) => {
            const { project, handoff, onCreated } = newThreadRequest;
            const text = await handoff?.summarize();
            if (currentProjectRef.current !== project) return;
            const created = await agent.createThread({
              separateCopy,
              providerId: handoff?.providerId,
            });
            if (!created || currentProjectRef.current !== project) return;
            if (text || attachments.length > 0) {
              setAgentDraftInjection({
                id: Date.now(),
                text: text ?? "",
                attachments,
                threadId: created.summary.id,
                projectPath: project,
              });
            }
            onCreated?.();
            setNewThreadRequest(null);
          }}
        />
      )}
      {mergePreview && mergePreview.dir === daemon.projectPath && (
        <Modal
          title="Apply changes to main project"
          className="max-w-3xl"
          onClose={() => !mergePending && setMergePreview(null)}
        >
          <div className="space-y-2 p-4">
            <p className="text-sm text-muted">Review changes to {mergePreview.targetBranch}.</p>
            <textarea
              readOnly
              rows={12}
              aria-label="Changes to the main project"
              className="max-h-[50vh] w-full resize-none overflow-auto rounded-lg border border-border bg-panel p-3 font-mono text-xs"
              value={mergePreview.diff || "No file changes."}
              wrap="off"
            />
            {mergeError && (
              <p role="alert" className="text-xs text-error">
                {mergeError}
              </p>
            )}
          </div>
          <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => setMergePreview(null)}
              disabled={mergePending}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              onClick={() => void applyThreadChanges()}
              disabled={mergePending}
            >
              {mergePending ? "Applying…" : "Apply changes"}
            </button>
          </div>
        </Modal>
      )}
      {delegateRequest && delegateRequest.parent.projectPath === daemon.projectPath && (
        <DelegateDialog
          parent={delegateRequest.parent}
          providers={agent.providers}
          loading={agent.loadingProviders}
          onClose={() => setDelegateRequest(null)}
          onDelegate={handleDelegateTask}
        />
      )}

      {topBar.tabs && (
        <div className="relative z-20 flex shrink-0 items-center justify-between gap-2 px-3.5 py-1">
          <div
            aria-label="Workspace"
            role="tablist"
            onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              const index = WORKSPACE_VIEWS.indexOf(workspaceView);
              const nextIndex =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? WORKSPACE_VIEWS.length - 1
                    : (index + (event.key === "ArrowLeft" ? -1 : 1) + WORKSPACE_VIEWS.length) %
                      WORKSPACE_VIEWS.length;
              const nextView = WORKSPACE_VIEWS[nextIndex];
              if (!nextView) return;
              event.preventDefault();
              activateWorkspaceTab(nextView);
              document.getElementById(`workspace-tab-${nextView}`)?.focus();
            }}
            className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-lg bg-sunken p-0.5"
          >
            {WORKSPACE_VIEWS.map((view) => (
              <button
                key={view}
                type="button"
                role="tab"
                id={`workspace-tab-${view}`}
                aria-controls={workspaceView === view ? `workspace-panel-${view}` : undefined}
                tabIndex={workspaceView === view ? 0 : -1}
                aria-selected={workspaceView === view}
                onClick={() => activateWorkspaceTab(view)}
                className={`inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-md px-3 text-[13px] ${workspaceView === view ? "bg-panel text-foreground-strong shadow-xs" : "text-muted hover:text-foreground"}`}
              >
                {workspaceLabels[view]}
                {view === "agents" && waitingThreads > 0 && (
                  <span className="sr-only">, {waitingThreads} waiting</span>
                )}
                {view === "agents" && waitingThreads > 0 && (
                  <span
                    aria-hidden="true"
                    className="rounded-full bg-[var(--warn-badge-bg)] px-1.5 text-[11px] tabular-nums text-[var(--warn-badge-text)]"
                  >
                    {waitingThreads}
                  </span>
                )}
              </button>
            ))}
          </div>
          {topBar.compile && (
            <div ref={layoutRef}>
              <ToolbarMenu
                label="Layout"
                trigger={
                  <>
                    <SidebarSimpleIcon className="size-4" aria-hidden="true" /> Layout
                  </>
                }
                open={showLayoutMenu}
                onOpenChange={setShowLayoutMenu}
                items={layoutItems}
              />
            </div>
          )}
        </div>
      )}

      {/* Main Workspace Area: Rail on Warm Paper + White Inset Frames */}
      <main
        className={
          isHomeVisible
            ? "isolate flex-1 min-h-0 flex relative overflow-hidden"
            : "isolate flex-1 min-h-0 flex relative overflow-hidden px-2 pt-2 pb-2 gap-2"
        }
      >
        {showUsageDashboard ? (
          <div className="min-w-0 flex-1 overflow-auto">
            <UsageDashboard
              providers={agent.providers}
              currentProjectPath={daemon.projectPath}
              threadTitles={Object.fromEntries(
                mergedOrchestrationThreads.map((thread) => [thread.id, thread.title]),
              )}
              onActionsChange={setUsageActions}
            />
          </div>
        ) : isHomeVisible ? (
          <div className="min-w-0 flex-1">
            <HomeWorkspace
              welcomeModeChoice={welcomeModeChoice}
              searchShortcut={`${mod}P`}
              onChooseMode={changeWorkspaceMode}
              onSkipModeChoice={() => {
                setWelcomeModeChoice(false);
                try {
                  localStorage.setItem("workspace-mode:chosen", "yes");
                } catch {
                  /* Session only. */
                }
              }}
              recentProjects={recentProjects.projects}
              threadCounts={threadCountsByProject}
              compilersStatus={latexCompiler.compilersStatus}
              providers={agent.providers}
              providersLoading={agent.loadingProviders}
              onOpenProject={handleOpenRecentProject}
              onRemoveProject={recentProjects.removeProject}
              onClearProjects={recentProjects.clearAll}
              onOpenFolder={handleOpenFolder}
              onNewProject={() => void handleNewLatexProject()}
              onCloneFromGit={() => setShowCloneDialog(true)}
              onRefreshCompilers={latexCompiler.detectCompilers}
              onRefreshProviders={agent.refreshProviders}
              onRefreshRateLimits={agent.refreshRateLimits}
              onOpenAgentSettings={handleOpenAgentSettings}
            />
          </div>
        ) : null}
        {(() => {
          const isWriteView = Boolean(
            daemon.projectPath &&
              workspaceMode === "ide" &&
              workspaceView === "write" &&
              !showUsageDashboard &&
              !showHomeWorkspace,
          );
          const isAgentsView = Boolean(
            daemon.projectPath &&
              (workspaceMode === "chat" || workspaceView === "agents") &&
              !showUsageDashboard &&
              !showHomeWorkspace,
          );
          const hasPdfPane = isWriteView || (isAgentsView && workspaceMode === "chat");
          const isPdfOpen = isWriteView ? showLivePreviewEffective : showChatPdf;
          const previewWidth = Math.min(
            maxPreviewWidth,
            isWriteView && showRightPanel && isPdfOpen ? threePanePdfWidth : livePreviewWidth,
          );
          const isDockedVisible = isWriteView && showRightPanel;
          const isAgentVisible = isAgentsView || isDockedVisible;
          const isMainWorkspaceVisible = isWriteView || isAgentsView;
          const inspectorGitStatus = activeWorktreePath ? worktreeGitStatus : gitStatus;
          const checkoutPath = activeWorktreePath ?? daemon.projectPath;

          return (
            <div
              id={isAgentsView ? "workspace-panel-agents" : "workspace-panel-write"}
              {...(daemon.projectPath &&
                isMainWorkspaceVisible && {
                  role: "tabpanel",
                  "aria-labelledby": isAgentsView ? "workspace-tab-agents" : "workspace-tab-write",
                })}
              className={
                isMainWorkspaceVisible
                  ? "flex-1 min-w-0 min-h-0 flex relative overflow-hidden gap-2"
                  : "hidden"
              }
            >
              {isWriteView && daemon.projectPath && (
                <div id="project-sidebar" className="flex shrink-0">
                  {showSidebar ? (
                    <>
                      <aside
                        style={{
                          width:
                            resizing === "sidebar" ? "var(--sidebar-width)" : expandedSidebarWidth,
                          willChange: resizing === "sidebar" ? "width" : undefined,
                        }}
                        className="flex flex-col flex-shrink-0 overflow-hidden bg-bg px-2 pt-2.5 pb-2 gap-1"
                      >
                        {/* 1. FILES */}
                        <div className="flex-1 min-h-[120px] flex flex-col overflow-hidden">
                          <FileSidebarPanel
                            searchFocusRequest={searchFocusRequest}
                            lastHandledSearchFocus={lastHandledSearchFocus}
                            projectPath={daemon.projectPath}
                            files={daemon.files}
                            selectedFile={selectedFile}
                            highlightedFile={highlightedFile}
                            onFileSelect={handleFileSelect}
                            readFile={daemon.readFile}
                            onSearchResult={(path, line) => {
                              setVisualMode(false);
                              void handleFileSelect(path).then(() => setPendingGoToLine(line));
                            }}
                            onCreateFile={() => setCreateDialog({ type: "file" })}
                            onCreateDirectory={() => setCreateDialog({ type: "directory" })}
                            onRefreshFiles={daemon.refreshFiles}
                            sidebarShortcut={`${mod}\\`}
                            onCollapseSidebar={() => {
                              toggleSidebar();
                              requestAnimationFrame(() =>
                                document
                                  .querySelector<HTMLButtonElement>(
                                    '#project-sidebar button[aria-label="Expand project sidebar"]',
                                  )
                                  ?.focus(),
                              );
                            }}
                            fileVoiceDots={fileVoiceDots}
                            mainFile={latexSettings.settings.mainFile}
                            gitStatusByPath={gitStatusByPath}
                            errorCountByPath={errorCountByPath}
                            activeProviderId={agent.activeProviderStatus?.id}
                            onPlanRename={handlePlanRename}
                            onApplyRename={handleApplyRename}
                            onSetMainFile={(node) => void latexSettings.setMainFile(node.path)}
                            onAskAgentOpening={(node) => {
                              openDockedAgentPanel();
                              setAgentDraftInjection({ id: Date.now(), text: `@${node.path} ` });
                            }}
                            fileOperations={{
                              createFile: daemon.createFile,
                              createDirectory: daemon.createDirectory,
                              renamePath: daemon.renamePath,
                              deletePath: daemon.deletePath,
                              duplicateFile: daemon.duplicateFile,
                            }}
                          />
                        </div>

                        {/* 2. OUTLINE */}
                        {selectedFile && /\.tex$/i.test(selectedFile) && (
                          <>
                            <div className="h-px bg-border mx-1.5 my-1.5 shrink-0" />
                            <div className="max-h-[160px] flex flex-col min-h-0 overflow-hidden">
                              <SidebarOutlinePanel
                                compact
                                cursorLine={cursorPosition.line}
                                activeFile={selectedFile}
                                content={outlineContent}
                                onJumpToLine={handleOutlineJumpToLine}
                                onOpenInputFile={handleOutlineOpenInputFile}
                              />
                            </div>
                          </>
                        )}

                        {/* 3. THREADS */}
                        <div className="h-px bg-border mx-1.5 my-1.5 shrink-0" />
                        <div className="flex flex-col min-h-0 shrink-0">
                          <div className="h-7 px-1 pl-2 flex items-center">
                            <span className="ox-sec">Threads</span>
                            <button
                              type="button"
                              onClick={() => openNewThread(openDockedAgentPanel)}
                              className="ml-auto text-[12px] text-foreground hover:bg-subtle px-1.5 py-0.5 rounded-md transition-colors"
                            >
                              + New
                            </button>
                          </div>
                          <div className="max-h-[210px] overflow-y-auto space-y-0.5">
                            {projectThreads.length === 0 ? (
                              <div className="text-[12px] text-muted px-2 py-2 text-center">
                                No threads yet
                              </div>
                            ) : (
                              projectThreads.map((thread) => {
                                const isActive = thread.id === agent.activeThread?.summary.id;
                                const voice = VOICE_COLORS[thread.providerId] ?? VOICE_COLORS.you;
                                const ageMin = Math.max(
                                  1,
                                  Math.round((Date.now() - thread.updatedAt) / 60000),
                                );
                                const ageLabel =
                                  ageMin < 60
                                    ? `${ageMin}m`
                                    : ageMin < 1440
                                      ? `${Math.floor(ageMin / 60)}h`
                                      : `${Math.floor(ageMin / 1440)}d`;
                                const stateLabel =
                                  thread.status === "running"
                                    ? "editing"
                                    : thread.status === "waiting_input"
                                      ? "waiting"
                                      : isActive && showRightPanel
                                        ? "docked →"
                                        : "done";

                                return (
                                  <button
                                    key={thread.id}
                                    type="button"
                                    onClick={() => {
                                      void agent.loadThread(thread.id);
                                      openDockedAgentPanel();
                                    }}
                                    className={`w-full text-left px-2 py-1.5 rounded-[8px] flex gap-2.5 transition-colors ${
                                      isActive
                                        ? "bg-panel ring-1 ring-border shadow-xs"
                                        : "hover:bg-subtle"
                                    }`}
                                  >
                                    <span
                                      className="w-[3px] rounded-[2px] shrink-0"
                                      style={{
                                        backgroundColor: voice.ink,
                                        opacity: thread.status === "idle" && !isActive ? 0.45 : 1,
                                      }}
                                      aria-hidden="true"
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center gap-1.5">
                                        <span className="font-medium text-[12.5px] text-foreground truncate">
                                          {thread.title || "Untitled thread"}
                                        </span>
                                        {thread.status === "running" ? (
                                          <span
                                            className="ml-auto flex items-center gap-1 text-[11px] shrink-0"
                                            style={{ color: voice.text }}
                                          >
                                            <span
                                              className="size-1.5 rounded-full"
                                              style={{ backgroundColor: voice.ink }}
                                              aria-hidden="true"
                                            />
                                            live
                                          </span>
                                        ) : thread.status === "waiting_input" ? (
                                          <span className="ml-auto bg-warn-bg border border-[var(--warn-line)] text-warn rounded-full px-1.5 text-[10.5px] font-semibold leading-4 shrink-0">
                                            Approve
                                          </span>
                                        ) : (
                                          <span className="ml-auto text-[11px] text-muted shrink-0">
                                            {ageLabel}
                                          </span>
                                        )}
                                      </div>
                                      <div className="text-[11.5px] text-muted mt-0.5 flex items-center gap-1 truncate">
                                        <ProviderIcon
                                          providerId={thread.providerId}
                                          className="size-3 shrink-0"
                                        />
                                        <span className="truncate">
                                          {formatProviderDisplayName(thread.providerId)} ·{" "}
                                          {stateLabel}
                                        </span>
                                      </div>
                                    </div>
                                  </button>
                                );
                              })
                            )}

                            {(() => {
                              const archivedThreads = agent.threads.filter((t) => t.archived);
                              if (archivedThreads.length === 0) return null;
                              return (
                                <div className="pt-0.5">
                                  <button
                                    type="button"
                                    onClick={() => setShowSettledThreads((prev) => !prev)}
                                    className="w-full h-[26px] px-2 rounded-[6px] flex items-center text-[12px] text-muted hover:bg-subtle transition-colors"
                                  >
                                    <span className="mr-1.5 text-[10px]" aria-hidden="true">
                                      {showSettledThreads ? "▾" : "▸"}
                                    </span>
                                    <span>Settled</span>
                                    <span className="ml-auto font-mono text-[11px]">
                                      {archivedThreads.length}
                                    </span>
                                  </button>
                                  {showSettledThreads && (
                                    <div className="space-y-0.5 mt-0.5 pl-2">
                                      {archivedThreads.map((t) => (
                                        <button
                                          key={t.id}
                                          type="button"
                                          onClick={() => {
                                            void agent.loadThread(t.id);
                                            openDockedAgentPanel();
                                          }}
                                          className="w-full text-left px-2 py-1 rounded-[6px] text-[12px] text-muted hover:text-foreground hover:bg-subtle truncate"
                                        >
                                          {t.title || "Untitled thread"}
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })()}
                          </div>
                        </div>

                        {/* 4. Sidebar Footer */}
                        <div className="mt-auto pt-1.5 flex items-center gap-2 px-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => setShowLatexSettings(true)}
                            className="size-7 rounded-[7px] inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle transition-colors shrink-0"
                            title="Settings"
                            aria-label="Settings"
                          >
                            <GearIcon className="size-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            onClick={handleOpenUsageDashboard}
                            className="flex-1 min-w-0 text-left rounded-[8px] px-2 py-1 hover:bg-subtle transition-colors"
                          >
                            <div className="flex items-center text-[11.5px] text-muted">
                              <span>Usage today</span>
                              {todayUsageByProvider.length > 0 && (
                                <span className="font-mono text-[11px] text-muted ml-auto">
                                  {(() => {
                                    const total = todayUsageByProvider.reduce(
                                      (sum, p) => sum + p.tokens,
                                      0,
                                    );
                                    return total >= 1000
                                      ? `${(total / 1000).toFixed(1)}k`
                                      : `${total}`;
                                  })()}
                                </span>
                              )}
                            </div>
                            <div className="flex gap-0.5 mt-1 h-[5px]" aria-hidden="true">
                              {todayUsageByProvider.length === 0 ? (
                                <span className="flex-1 rounded-[2px] bg-border" />
                              ) : (
                                todayUsageByProvider.map((entry) => {
                                  const voice = VOICE_COLORS[entry.providerId] ?? VOICE_COLORS.you;
                                  return (
                                    <span
                                      key={entry.providerId}
                                      className="rounded-[2px]"
                                      style={{
                                        flex: entry.tokens,
                                        backgroundColor: voice.ink,
                                      }}
                                    />
                                  );
                                })
                              )}
                            </div>
                          </button>
                        </div>
                      </aside>

                      <div className="relative group w-1.5 flex-shrink-0 -mx-0.5">
                        {/* biome-ignore lint/a11y/useSemanticElements: Interactive splitters need the separator role. */}
                        <div
                          role="separator"
                          aria-label="Resize project sidebar"
                          aria-orientation="vertical"
                          aria-valuemin={MIN_PANEL_WIDTH}
                          aria-valuemax={maxSidebarWidth}
                          aria-valuenow={expandedSidebarWidth}
                          tabIndex={0}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            event.preventDefault();
                            const change = (event.key === "ArrowRight" ? 10 : -10) * 1;
                            setSidebarWidth(
                              Math.min(
                                maxSidebarWidth,
                                Math.max(MIN_PANEL_WIDTH, expandedSidebarWidth + change),
                              ),
                            );
                          }}
                          onPointerDown={(event) => startResize("sidebar", event)}
                          onPointerMove={handleResizeDrag}
                          onPointerUp={endResize}
                          onPointerCancel={endResize}
                          onLostPointerCapture={endResize}
                          className="absolute inset-y-0 -left-1 -right-1 cursor-col-resize z-10 touch-none focus-visible:outline-2 focus-visible:outline-accent"
                        />
                        <div
                          className={`w-[2px] mx-auto h-full rounded-full transition-colors ${
                            resizing === "sidebar" ? "bg-accent" : "group-hover:bg-border-dark"
                          }`}
                        />
                      </div>
                    </>
                  ) : (
                    <aside
                      aria-label="Minimized project sidebar"
                      className="flex shrink-0 flex-col items-center gap-1 py-1"
                      style={{ width: MINIMIZED_SIDEBAR_WIDTH }}
                    >
                      <SidebarRailButton
                        icon={CaretRightIcon}
                        label="Expand project sidebar"
                        shortcut={`${mod}\\`}
                        onClick={() => {
                          toggleSidebar();
                          requestAnimationFrame(() =>
                            document.getElementById("collapse-project-sidebar")?.focus(),
                          );
                        }}
                      />
                      <SidebarRailButton
                        icon={MagnifyingGlassIcon}
                        label="Find in project"
                        onClick={focusProjectSearch}
                      />
                      <div className="mt-auto">
                        <SidebarRailButton
                          icon={GearIcon}
                          label="Settings"
                          onClick={() => setShowLatexSettings(true)}
                        />
                      </div>
                    </aside>
                  )}
                </div>
              )}

              {isAgentsView && workspaceMode === "chat" && showChatThreads && (
                <ChatThreadList
                  key={daemon.projectPath}
                  projectPath={daemon.projectPath}
                  onSelectMessage={(hit) => void openMatchingMessage(hit)}
                  threads={agent.threads}
                  activeId={agent.loadingThreadId ?? activeWorkspaceThread?.id}
                  onNew={openNewThread}
                  onSelect={selectChatThread}
                  onUpdate={agent.updateThread}
                />
              )}
              {isAgentsView && workspaceMode === "ide" && (
                <div
                  id="ide-agent-threads"
                  className={
                    compactAgents && compactIdePane !== "threads"
                      ? "hidden"
                      : "w-[284px] max-xl:w-[248px] shrink-0 overflow-hidden"
                  }
                >
                  <OrchestrationSidebar
                    key={daemon.projectPath}
                    onSelectMessage={(hit) => void openMatchingMessage(hit)}
                    threads={mergedOrchestrationThreads}
                    activeThreadId={agent.loadingThreadId ?? activeWorkspaceThread?.id}
                    activeProjectPath={daemon.projectPath}
                    prByThreadId={orchestration.pullRequests}
                    onOpenThread={(thread) => {
                      void handleOpenOrchestrationThread(thread).catch((error: unknown) =>
                        toast(String(error), "error"),
                      );
                    }}
                    onNewThread={() => openNewThread()}
                    onOpenUsage={handleOpenUsageDashboard}
                    todayUsageByProvider={todayUsageByProvider}
                  />
                </div>
              )}

              {/* Primary Content Column: Top Row (Source | Docked Agent | PDF or Agents | Inspector) + Full-Width BuildActivityDrawer */}
              <div className="flex-1 min-w-0 min-h-0 flex flex-col gap-2 overflow-hidden">
                <div className="flex-1 min-h-0 min-w-0 flex gap-2 relative overflow-hidden">
                  <div
                    className={
                      isWriteView
                        ? "flex-1 min-w-[360px] w-0 flex flex-col overflow-hidden ox-frame rounded-xl!"
                        : "hidden"
                    }
                  >
                    {daemon.projectPath && editorPanelItems.length > 0 ? (
                      <div ref={editorWorkspaceRef} className="relative flex-1 min-h-0">
                        {splitDropHint && (
                          <div className="pointer-events-none absolute inset-0 z-10">
                            <div
                              className={`absolute inset-y-0 w-1/2 transition-opacity duration-100 ${
                                splitDropHint === "left"
                                  ? "left-0 border-r border-accent/40 bg-accent-soft/40"
                                  : "right-0 border-l border-accent/40 bg-accent-soft/40"
                              }`}
                            />
                          </div>
                        )}

                        <DockviewPanelLayout
                          panels={editorPanelItems}
                          className="dockview-editor-layout"
                        />
                      </div>
                    ) : (
                      <div className="flex-1 min-h-0 overflow-y-auto relative ox-home-grid">
                        <div className="h-full flex flex-col items-center justify-center text-center px-6 space-y-2 relative z-10">
                          <div className="text-[15px] font-semibold text-foreground-strong">
                            No file open
                          </div>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={openPalette}
                          >
                            <MagnifyingGlassIcon className="size-4" />
                            Find a file
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Single persistent AgentPanel across Write (docked), Agents (full), and History (hidden) */}
                  <div
                    aria-hidden={!isAgentVisible}
                    className={
                      isAgentsView
                        ? "flex-1 min-w-0 min-h-0 flex overflow-hidden"
                        : isDockedVisible
                          ? "flex flex-shrink-0 overflow-hidden "
                          : "hidden"
                    }
                    style={
                      isDockedVisible
                        ? {
                            width:
                              resizing === "right"
                                ? "calc(var(--right-panel-width) + 6px)"
                                : effectiveRightPanelWidth + 6,
                          }
                        : undefined
                    }
                  >
                    {isDockedVisible && (
                      <div className="relative group w-1.5 flex-shrink-0 mr-0.5">
                        {/* biome-ignore lint/a11y/useSemanticElements: Interactive splitters need the separator role. */}
                        <div
                          role="separator"
                          aria-label="Resize agent panel"
                          aria-orientation="vertical"
                          aria-valuemin={minRightWidth}
                          aria-valuemax={maxRightWidth}
                          aria-valuenow={effectiveRightPanelWidth}
                          tabIndex={0}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            event.preventDefault();
                            const change = (event.key === "ArrowRight" ? 10 : -10) * -1;
                            setRightPanelWidth(
                              Math.min(
                                maxRightWidth,
                                Math.max(minRightWidth, effectiveRightPanelWidth + change),
                              ),
                            );
                          }}
                          onPointerDown={(event) => startResize("right", event)}
                          onPointerMove={handleResizeDrag}
                          onPointerUp={endResize}
                          onPointerCancel={endResize}
                          onLostPointerCapture={endResize}
                          className="absolute inset-y-0 -left-1 -right-1 cursor-col-resize z-10 touch-none focus-visible:outline-2 focus-visible:outline-accent"
                        />
                        <div
                          className={`w-[2px] mx-auto h-full rounded-full transition-colors ${
                            resizing === "right" ? "bg-accent" : "group-hover:bg-border-dark"
                          }`}
                        />
                      </div>
                    )}
                    <aside
                      style={
                        isDockedVisible
                          ? {
                              width:
                                resizing === "right"
                                  ? "var(--right-panel-width)"
                                  : effectiveRightPanelWidth,
                              willChange: resizing === "right" ? "width" : undefined,
                            }
                          : undefined
                      }
                      className={
                        isAgentsView
                          ? "ox-frame relative flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden"
                          : "ox-frame flex flex-col flex-shrink-0"
                      }
                    >
                      {isAgentsView && workspaceMode === "ide" && compactAgents && (
                        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2 py-1">
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm whitespace-nowrap"
                            aria-controls="ide-agent-threads"
                            aria-expanded={compactIdePane === "threads"}
                            onClick={() =>
                              setCompactIdePane((pane) => (pane === "threads" ? null : "threads"))
                            }
                          >
                            Threads
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm whitespace-nowrap"
                            aria-controls="ide-project-details"
                            aria-expanded={compactIdePane === "details"}
                            onClick={() =>
                              setCompactIdePane((pane) => (pane === "details" ? null : "details"))
                            }
                          >
                            Project details
                            {activeWorkspaceThread &&
                              getThreadFamily(activeWorkspaceThread, mergedOrchestrationThreads)
                                .children.length > 0 &&
                              " · Children"}
                          </button>
                        </div>
                      )}
                      {isAgentsView && workspaceMode === "chat" && (
                        <>
                          <div className="flex shrink-0 items-center justify-between gap-1 border-b border-border px-2 py-1">
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm whitespace-nowrap"
                              ref={chatThreadsToggle}
                              onClick={toggleChatThreads}
                              aria-pressed={showChatThreads}
                              aria-label="Threads"
                              title="Toggle thread list"
                            >
                              <SidebarSimpleIcon className="size-4" aria-hidden="true" />
                            </button>
                            <div className="ml-auto flex items-center gap-1">
                              <button
                                ref={chatScoreButton}
                                type="button"
                                className="btn btn-ghost btn-sm whitespace-nowrap"
                                aria-controls="chat-score-dock"
                                aria-expanded={chatScoreVisible}
                                aria-keyshortcuts="Meta+Shift+J Control+Shift+J"
                                title={`Score (${modShift}J)`}
                                onClick={toggleChatScore}
                              >
                                Score
                              </button>
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm whitespace-nowrap"
                                onClick={toggleChatPdf}
                                aria-pressed={showChatPdf}
                              >
                                {showChatPdf ? "Hide PDF" : "Show PDF"}
                              </button>
                              {commentToggle}
                            </div>
                          </div>
                          {commentControls}
                        </>
                      )}
                      <AgentErrorBoundary onReset={handleResetAgentBoundary}>
                        <AgentPanel
                          onNewThread={openNewThread}
                          captureCurrentPdf={
                            currentPdf && currentPdf.projectPath === daemon.projectPath
                              ? captureCurrentPdf
                              : undefined
                          }
                          onPreviewPdf={(dir, threadId, checkpointId) =>
                            void previewProposal(dir, threadId, checkpointId)
                          }
                          previewBuilding={proposalBuilding}
                          onCancelPreview={() => {
                            void closeProposal();
                          }}
                          messageSearchTarget={messageSearchTarget}
                          chatMode={workspaceMode === "chat"}
                          lineageThreads={mergedOrchestrationThreads}
                          onOpenDelegate={
                            activeWorkspaceThread && !activeWorkspaceThread.archived
                              ? openDelegate
                              : undefined
                          }
                          score={{
                            lanes: score.lanes,
                            threads: agent.threads,
                            start: score.start,
                            end: score.end,
                          }}
                          scoreDock={chatScoreDock}
                          turnBuilds={turnBuilds}
                          chatHasGit={(activeWorktreePath ? worktreeGitStatus : gitStatus)?.isRepo}
                          agent={agent}
                          beforeChatMutation={(checkout) => {
                            if (
                              checkout === daemon.projectPath &&
                              (Object.values(pendingSourceWritesRef.current).some(Boolean) ||
                                Object.keys(failedSourceWrites).length)
                            )
                              throw new Error("Wait for the editor to finish saving");
                            if (
                              projectThreads.some(
                                (thread) =>
                                  (thread.workspacePath ?? thread.projectPath) === checkout &&
                                  (thread.status === "running" ||
                                    thread.status === "waiting_input"),
                              )
                            )
                              throw new Error(
                                "Wait for active agent turns in this checkout to finish",
                              );
                          }}
                          onChatFilesChanged={() => {
                            void daemon.refreshFiles();
                            void daemon.refreshGitStatus();
                          }}
                          agentSettings={agentSettings.settings}
                          onUpdateAgentSettings={agentSettings.updateSettings}
                          onSetDefaultModel={agentSettings.setDefaultModel}
                          onSetDefaultEffort={agentSettings.setDefaultEffort}
                          projectPath={daemon.projectPath}
                          files={daemon.files}
                          activeFile={selectedFile ?? null}
                          usageOpen={agentUsageOpen}
                          onUsageOpenChange={handleAgentUsageOpenChange}
                          draftInjection={agentDraftInjection}
                          onDraftConsumed={handleAgentDraftConsumed}
                          onFileClick={
                            isAgentsView ? handleAgentsWorkspaceFileClick : handleAgentFileClick
                          }
                          onRunTerminalCommand={handleAgentRunTerminalCommand}
                          onApproveInteraction={score.approveWait}
                          onOpenAgentSettings={handleOpenAgentSettings}
                          onOpenWorkspace={
                            daemon.projectPath ? handleOpenAgentsWorkspace : undefined
                          }
                          mode={isAgentsView ? "workspace" : "docked"}
                          threePane={
                            workspaceView === "write" &&
                            showRightPanel &&
                            Boolean(daemon.projectPath && showLivePreviewEffective)
                          }
                          onSwitchToPdf={handleSwitchDockedToPdf}
                          onDockInWrite={
                            workspaceMode === "ide" ? handleDockAgentInWrite : undefined
                          }
                          latestBuildLogExcerpt={latestBuildLogExcerpt}
                          spellCheck={editorSettings.settings.spellCheck}
                          onClose={isAgentsView ? handleCloseAgentsView : handleCloseRightPanel}
                        />
                      </AgentErrorBoundary>
                    </aside>
                  </div>

                  {hasPdfPane && daemon.projectPath && (
                    <div
                      ref={previewPaneRef}
                      data-open={isPdfOpen}
                      data-dragging={resizing === "preview"}
                      inert={!isPdfOpen}
                      aria-hidden={!isPdfOpen}
                      style={
                        {
                          "--preview-width": `${previewWidth}px`,
                          "--preview-splitter-space": `${PDF_SPLITTER_SPACE}px`,
                        } as CSSProperties
                      }
                      className="pdf-pane relative -ml-2 h-full shrink-0 overflow-clip"
                    >
                      <div className="absolute inset-y-0 right-[var(--preview-current-width)] w-[var(--preview-splitter-space)] group">
                        {/* biome-ignore lint/a11y/useSemanticElements: A focusable interactive splitter requires the separator role. */}
                        <div
                          role="separator"
                          aria-label="Resize PDF preview"
                          aria-orientation="vertical"
                          aria-valuemin={minPreviewWidth}
                          aria-valuemax={maxPreviewWidth}
                          aria-valuenow={previewWidth}
                          tabIndex={0}
                          onKeyDown={(event) => {
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            event.preventDefault();
                            setLivePreviewWidth(
                              Math.min(
                                maxPreviewWidth,
                                Math.max(
                                  minPreviewWidth,
                                  previewWidth + (event.key === "ArrowLeft" ? 10 : -10),
                                ),
                              ),
                            );
                          }}
                          onPointerDown={(event) => startResize("preview", event)}
                          onPointerMove={handleResizeDrag}
                          onPointerUp={endResize}
                          onPointerCancel={endResize}
                          onLostPointerCapture={endResize}
                          className="absolute inset-0 cursor-col-resize z-10 touch-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                        />
                        <div
                          className={`w-[2px] mx-auto h-full rounded-full transition-colors ${
                            resizing === "preview" ? "bg-accent" : "group-hover:bg-border-dark"
                          }`}
                        />
                      </div>
                      <div
                        ref={previewPanelRef}
                        className={`absolute inset-y-0 right-0 w-[var(--preview-current-width)] border border-border bg-stage overflow-hidden shadow-[var(--frame-shadow)] ${
                          isWriteView ? "rounded-xl" : "rounded-[10px]"
                        }`}
                      >
                        <div
                          className="pdf-pane-content size-full"
                          style={{ pointerEvents: resizing ? "none" : undefined }}
                        >
                          {(isPdfOpen || mountedPdfProject === daemon.projectPath) && (
                            <LivePdfPreview
                              key={daemon.projectPath}
                              proposal={proposal}
                              proposalView={proposalView}
                              onProposalView={setProposalView}
                              proposalAction={proposalAction}
                              onAcceptProposal={acceptProposal}
                              onReviseProposal={reviseProposal}
                              onCloseProposal={() => {
                                void closeProposal();
                              }}
                              enableComments={isAgentsView && workspaceMode === "chat"}
                              projectPath={daemon.projectPath}
                              mainFile={latexSettings.settings.mainFile}
                              pdfPath={latexCompiler.pdfPath}
                              candidate={latexCompiler.previewArtifact}
                              displayedArtifact={latexCompiler.displayedArtifact}
                              canDisplayArtifact={latexCompiler.canDisplayArtifact}
                              onDisplayed={latexCompiler.acknowledgePreview}
                              liveEnabled={liveEnabled}
                              texpressoEnabled={latexSettings.settings.experimentalTexpresso}
                              texpressoStatus={latexCompiler.texpressoStatus}
                              texpressoPreview={latexCompiler.texpressoPreview}
                              texpressoHighlight={texpressoHighlight}
                              onTexpressoClick={handleTexpressoClick}
                              onTexpressoPage={latexCompiler.setTexpressoPage}
                              onTexpressoPaint={latexCompiler.onTexpressoPaint}
                              onToggleLive={handleToggleLive}
                              liveEngineStatus={latexCompiler.liveEngineStatus}
                              liveEngineNotice={latexCompiler.liveEngineNotice}
                              liveLatencyMs={latexCompiler.liveLatencyMs}
                              compileStatus={latexCompiler.compileStatus}
                              compileLog={latexCompiler.compileLog}
                              diagnostics={latexCompiler.diagnostics}
                              lastResult={latexCompiler.lastResult}
                              lastCompileDurationMs={latexCompiler.lastCompileDurationMs}
                              autoCompile={latexSettings.settings.autoCompile}
                              autoCompileDebounceMs={latexSettings.settings.autoCompileDelayMs}
                              staleAgentEdits={staleAgentEdits}
                              compiler={latexSettings.settings.compiler}
                              compilersStatus={latexCompiler.compilersStatus}
                              shellEscape={latexSettings.settings.shellEscape}
                              highlightTarget={pdfHighlightTarget}
                              commentMarkers={visibleCommentMarkers}
                              onCommentMarkerClick={(id) => {
                                setFocusedComment((previous) => ({
                                  id,
                                  request: (previous?.request ?? 0) + 1,
                                }));
                                setShowComments(true);
                              }}
                              onCompile={handleCompileShortcut}
                              onStopCompile={handleStopCompile}
                              onToggleAutoCompile={handleToggleAutoCompile}
                              onChangeCompiler={(nextCompiler) => {
                                void latexSettings.updateSettings({ compiler: nextCompiler });
                              }}
                              onToggleShellEscape={() => {
                                void latexSettings.updateSettings({
                                  shellEscape: !latexSettings.settings.shellEscape,
                                });
                              }}
                              onOpenBuildSettings={() => {
                                setSettingsInitialTab("build");
                                setShowLatexSettings(true);
                              }}
                              onSelectMainFile={() => setShowMainFileDialog(true)}
                              onCleanAuxFiles={handleCleanAuxFiles}
                              onForwardSync={handleLivePreviewForwardSync}
                              onSynctexClick={handleLivePreviewSynctexClick}
                              onJumpToDiagnostic={handleJumpToDiagnostic}
                              onFixDiagnosticsWithAi={handleFixDiagnosticsWithAi}
                              hasBuildLog={Boolean(latestBuildLogExcerpt)}
                              onOpenBuildActivity={isWriteView ? openBuildActivity : undefined}
                              onClose={
                                isAgentsView && workspaceMode === "chat"
                                  ? () => {
                                      void closeProposal();
                                      setShowChatPdf(false);
                                      setCompactChatPane(null);
                                    }
                                  : handleCloseLivePreview
                              }
                            />
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {isAgentsView && workspaceMode === "ide" && (
                    <div
                      id="ide-project-details"
                      className={
                        compactAgents && compactIdePane !== "details"
                          ? "hidden"
                          : "w-[308px] max-xl:w-[264px] shrink-0 overflow-hidden"
                      }
                    >
                      <ProjectInspector
                        key={activeWorkspaceThread?.id ?? daemon.projectPath}
                        projectPath={daemon.projectPath}
                        workspacePath={activeWorktreePath}
                        workspaceBranch={activeThreadBranch}
                        gitStatus={inspectorGitStatus?.isRepo ? inspectorGitStatus : null}
                        branchPr={
                          activeWorkspaceThread
                            ? orchestration.pullRequests[activeWorkspaceThread.id]
                            : null
                        }
                        activeThread={activeWorkspaceThread}
                        threads={mergedOrchestrationThreads}
                        error={orchestration.error}
                        onOpenThread={(thread) =>
                          void handleOpenOrchestrationThread(thread).catch((error: unknown) =>
                            toast(String(error), "error"),
                          )
                        }
                        onChangeAgentDelegation={
                          activeWorkspaceThread
                            ? (allowAgentDelegation) =>
                                void agent.updateThread(activeWorkspaceThread.id, {
                                  allowAgentDelegation,
                                })
                            : undefined
                        }
                        onStopThread={agent.interruptTurn}
                        onSteerThread={agent.steerTurn}
                        onDelegate={
                          activeWorkspaceThread && !activeWorkspaceThread.archived
                            ? () => openDelegate()
                            : undefined
                        }
                        onSchedule={handleScheduleThread}
                        onCancelSchedule={
                          activeWorkspaceThread?.schedule
                            ? async () => {
                                await invoke("agent_set_thread_schedule", {
                                  projectPath: activeWorkspaceThread.projectPath,
                                  threadId: activeWorkspaceThread.id,
                                  schedule: null,
                                });
                              }
                            : undefined
                        }
                        onCreateWorktree={
                          gitStatus?.hasCommits &&
                          activeWorkspaceThread &&
                          !activeWorktreePath &&
                          activeWorkspaceThread.lineageKind !== "delegate" &&
                          !activeWorkspaceThread.providerSessionId &&
                          activeWorkspaceThread.messageCount === 0
                            ? handleCreateThreadWorktree
                            : undefined
                        }
                        onRemoveWorktree={ownsActiveCopy ? removeThreadCopy : undefined}
                        onMergeWorktree={
                          activeWorktreePath && gitStatus?.branch
                            ? handleMergeThreadWorktree
                            : undefined
                        }
                        onCheckPullRequest={
                          inspectorGitStatus?.remote && activeWorkspaceThread
                            ? () => refreshPullRequest(activeWorkspaceThread)
                            : undefined
                        }
                        onCommitAndPr={
                          inspectorGitStatus?.remote && activeWorkspaceThread
                            ? () =>
                                handleRequestPullRequest(activeWorkspaceThread, inspectorGitStatus)
                            : undefined
                        }
                        onReviewChanges={
                          !activeWorktreePath && gitStatus?.isRepo
                            ? () => setWorkspaceView("history")
                            : undefined
                        }
                        onPull={
                          !activeWorktreePath && gitStatus?.remote ? handleGitPull : undefined
                        }
                        onPush={
                          !activeWorktreePath && gitStatus?.remote ? handleGitPush : undefined
                        }
                        lastBuild={{
                          mainFile: latexSettings.settings.mainFile,
                          durationMs: latexCompiler.lastCompileDurationMs,
                          builtAt: latexCompiler.lastPdfBuildStartedAt,
                          status: latexCompiler.compileStatus,
                          staleAgentEdits,
                          errorCount: latexCompiler.diagnostics.filter(
                            (d) => d.severity === "error",
                          ).length,
                        }}
                        fileVoiceByPath={fileVoiceByPath}
                        diffPanel={
                          checkoutPath && inspectorGitStatus?.isRepo ? (
                            <WorkspaceChanges
                              key={checkoutPath}
                              directory={checkoutPath}
                              status={inspectorGitStatus}
                              onChanged={
                                activeWorktreePath ? refreshWorktreeStatus : daemon.refreshGitStatus
                              }
                            />
                          ) : undefined
                        }
                        pdfPanel={
                          !activeWorktreePath && latexCompiler.pdfPath ? (
                            <PdfViewer
                              src={convertFileSrc(latexCompiler.pdfPath, "project-asset")}
                              refreshKey={latexCompiler.pdfVersion}
                            />
                          ) : undefined
                        }
                        terminalPanel={
                          <TerminalPanel
                            embedded
                            open
                            projectPath={activeWorktreePath ?? daemon.projectPath}
                            shellMode={editorSettings.settings.terminalShellMode}
                            customShell={editorSettings.settings.terminalShellPath}
                            fontFamily={editorSettings.settings.terminalFontFamily}
                            fontSize={editorSettings.settings.terminalFontSize}
                            lineHeight={editorSettings.settings.terminalLineHeight}
                            prefersReducedMotion={Boolean(prefersReducedMotion)}
                            onClose={() => setWorkspaceView("write")}
                          />
                        }
                      />
                    </div>
                  )}
                </div>

                {isAgentsView && workspaceMode === "chat" && (
                  <ChatScoreDock
                    open={chatScoreVisible}
                    height={chatScoreHeight}
                    maxHeight={maxChatScoreHeight}
                    onHeightChange={resizeChatScore}
                    onMinimize={toggleChatScore}
                    contentRef={setChatScoreDock}
                  />
                )}

                {/* LaTeX Install Prompt */}
                {isWriteView &&
                  daemon.projectPath &&
                  latexCompiler.compilersStatus &&
                  !hasAnyCompiler &&
                  !latexCompiler.liveEngineActive &&
                  !latexCompiler.isDetecting && (
                    <div className="border-t border-border">
                      <LaTeXInstallPrompt onRefreshCompilers={latexCompiler.detectCompilers} />
                    </div>
                  )}

                {isWriteView &&
                  Object.entries(failedSourceWrites).map(([path, content]) => (
                    <div
                      key={path}
                      className="flex items-center justify-between gap-2 rounded border border-error bg-error-bg px-3 py-1 text-xs text-error"
                    >
                      <span role="status">
                        Could not save <span className="font-mono">{path}</span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void retrySourceSave(path, content)}
                      >
                        Retry save
                      </button>
                    </div>
                  ))}
                {isWriteView && daemon.projectPath && (
                  <BuildActivityDrawer
                    activeTab={buildActivityTab}
                    onChange={openBuildActivity}
                    collapsed={buildActivityCollapsed}
                    onToggle={() => setBuildActivityCollapsed((p) => !p)}
                    scorePanel={
                      <ScoreDrawer
                        lanes={score.lanes}
                        start={score.start}
                        end={score.end}
                        onMark={(mark: ScoreMark) => {
                          if (mark.kind === "compile" && !mark.turnBuild) {
                            openBuildActivity("build-log");
                            return;
                          }
                          const path = mark.filePath
                            ? projectRelativePath(mark.projectPath, mark.filePath)
                            : null;
                          if (path) {
                            handleAgentFileClick(path);
                          }
                          if (mark.threadId) {
                            void agent.loadThread(mark.threadId);
                            openDockedAgentPanel();
                          }
                        }}
                      />
                    }
                    terminalPanel={
                      <TerminalPanel
                        embedded
                        projectPath={daemon.projectPath}
                        open={terminalMounted}
                        shellMode={editorSettings.settings.terminalShellMode}
                        customShell={editorSettings.settings.terminalShellPath}
                        fontFamily={editorSettings.settings.terminalFontFamily}
                        fontSize={editorSettings.settings.terminalFontSize}
                        lineHeight={editorSettings.settings.terminalLineHeight}
                        prefersReducedMotion={Boolean(prefersReducedMotion)}
                        onClose={() => setBuildActivityCollapsed(true)}
                        pendingCommand={pendingTerminalCommand}
                        onPendingCommandSent={() => setPendingTerminalCommand(null)}
                      />
                    }
                    diagnostics={latexCompiler.diagnostics}
                    threadStatuses={agent.threads
                      .filter((t) => !t.archived)
                      .slice(0, 3)
                      .map((t) => {
                        const name = shortProviderName(t.providerId);
                        const state =
                          t.status === "running"
                            ? "editing"
                            : t.status === "waiting_input"
                              ? "waiting"
                              : t.status === "error"
                                ? "error"
                                : t.messageCount > 0
                                  ? "done"
                                  : "idle";
                        return {
                          id: t.id,
                          providerId: t.providerId,
                          label: `${name} ${state}`,
                        };
                      })}
                    buildSummary={
                      latexCompiler.lastCompileDurationMs != null
                        ? `${latexCompiler.lastResult?.compiler ?? latexSettings.settings.compiler} · ${latexCompiler.compileStatus === "error" ? "failed after " : ""}${latexCompiler.lastCompileDurationMs} ms`
                        : undefined
                    }
                    mainFileLogName={
                      latexSettings.settings.mainFile
                        ? `${
                            latexSettings.settings.mainFile
                              .split("/")
                              .pop()
                              ?.replace(/\.tex$/i, "") ?? "main"
                          }.log`
                        : "main.log"
                    }
                    log={latexCompiler.compileLog}
                    onJumpToDiagnostic={handleJumpToDiagnostic}
                    onFixDiagnostics={handleFixDiagnosticsWithAi}
                    diagnosticSuggestion={(diagnostic) => {
                      const file = projectRelativePath(daemon.projectPath ?? "", diagnostic.file);
                      const isCurrentFile = file === selectedFile;
                      const suggestion = findMissingFileSuggestion({
                        diagnostic,
                        projectFiles: texFiles,
                        projectRoot: daemon.projectPath ?? undefined,
                        sourceContent: isCurrentFile ? fileContent : undefined,
                        recentRenames,
                      });
                      if (!suggestion) return null;
                      const { startOffset, endOffset, before, after } = suggestion;
                      const action =
                        isCurrentFile &&
                        startOffset !== undefined &&
                        endOffset !== undefined &&
                        before !== undefined &&
                        after !== undefined &&
                        fileContent.slice(startOffset, endOffset) === before
                          ? () =>
                              handleContentChange(
                                fileContent.slice(0, startOffset) +
                                  after +
                                  fileContent.slice(endOffset),
                              )
                          : () => handleJumpToDiagnostic(diagnostic);
                      return (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm mt-1"
                          onClick={action}
                        >
                          <span>
                            Did you mean{" "}
                            <code className="font-mono">{suggestion.suggestedArg}</code>?
                          </span>
                        </button>
                      );
                    }}
                  />
                )}
              </div>
            </div>
          );
        })()}

        {daemon.projectPath &&
          workspaceMode === "ide" &&
          workspaceView === "history" &&
          !showUsageDashboard &&
          !showHomeWorkspace && (
            <div
              id="workspace-panel-history"
              aria-labelledby="workspace-tab-history"
              role="tabpanel"
              className="flex-1 min-w-0 min-h-0 flex flex-col gap-2 overflow-hidden"
            >
              <div className="relative flex h-7 items-center gap-2 px-1 shrink-0">
                {!activeWorktreePath || activeWorkspaceThread?.archived ? (
                  <CheckoutChip />
                ) : (
                  <>
                    <span className="text-[11.5px] text-muted">Checkout</span>
                    <button
                      type="button"
                      onClick={() => setCheckoutMenuOpen((prev) => !prev)}
                      className="btn btn-secondary btn-sm h-7 px-2.5 text-[12px] inline-flex items-center gap-1.5"
                      aria-expanded={checkoutMenuOpen}
                    >
                      <span className="truncate max-w-[180px]">
                        {showThreadHistory ? "Separate copy" : "Main project"}
                      </span>
                      <span className="text-[10px] text-muted" aria-hidden="true">
                        ▾
                      </span>
                    </button>
                    {checkoutMenuOpen && (
                      <div className="absolute left-14 top-8 z-40 min-w-[190px] ox-popover p-1">
                        <button
                          type="button"
                          onClick={() => {
                            setShowThreadHistory(false);
                            setCheckoutMenuOpen(false);
                          }}
                          className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-[6px] text-[12px] text-left transition-colors ${
                            !showThreadHistory
                              ? "bg-subtle text-foreground-strong font-medium"
                              : "text-foreground hover:bg-subtle"
                          }`}
                        >
                          <span>Main project</span>
                          {!showThreadHistory && <span aria-hidden="true">✓</span>}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowThreadHistory(true);
                            setCheckoutMenuOpen(false);
                          }}
                          className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-[6px] text-[12px] text-left transition-colors ${
                            showThreadHistory
                              ? "bg-subtle text-foreground-strong font-medium"
                              : "text-foreground hover:bg-subtle"
                          }`}
                        >
                          <span className="truncate">Separate copy</span>
                          {showThreadHistory && <span aria-hidden="true">✓</span>}
                        </button>
                      </div>
                    )}
                    {showThreadHistory && gitStatus?.branch && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost whitespace-nowrap"
                        onClick={() =>
                          void handleMergeThreadWorktree().catch((error: unknown) =>
                            toast(String(error), "error"),
                          )
                        }
                      >
                        Review changes
                      </button>
                    )}
                    {showThreadHistory && ownsActiveCopy && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost whitespace-nowrap"
                        onClick={() =>
                          void removeThreadCopy().catch((error: unknown) =>
                            toast(String(error), "error"),
                          )
                        }
                      >
                        Remove copy
                      </button>
                    )}
                  </>
                )}
              </div>
              <HistoryWorkspace
                key={activeHistoryDir ?? daemon.projectPath}
                className="flex-1"
                projectDir={activeHistoryDir ?? daemon.projectPath}
                gitStatus={activeHistoryGitStatus}
                gitLogEntries={isViewingWorktreeHistory ? worktreeGitLog : daemon.gitLogEntries}
                selectedCommitHash={selectedHistoryCommit?.hash ?? null}
                onSelectCommit={(entry) => void handleSelectHistoryCommit(entry)}
                stagedChanges={activeHistoryStagedChanges}
                unstagedChanges={activeHistoryUnstagedChanges}
                fileVoiceByPath={isViewingWorktreeHistory ? undefined : fileVoiceByPath}
                commitMessage={commitMessage}
                onCommitMessageChange={setCommitMessage}
                onStageFile={handleStageFile}
                onUnstageFile={handleUnstageFile}
                onCommit={async (message) => {
                  await handleCommit(message);
                }}
                onCommitAndPush={
                  !isViewingWorktreeHistory && activeHistoryGitStatus?.remote
                    ? async (message) => {
                        if (await handleCommit(message)) {
                          await handleGitPush();
                        }
                      }
                    : undefined
                }
                onGenerateCommitMessageAI={handleGenerateCommitMessageAI}
                isGeneratingCommitMessageAI={isGeneratingCommitMessageAI}
                onPreviewGitFileDiff={(path, staged) =>
                  void handlePreviewHistoryFileDiff(path, staged)
                }
                onPublishToGitHub={
                  !isViewingWorktreeHistory ? () => void handlePublishToGitHub() : undefined
                }
                onOpenThread={(id) => {
                  const thread = orchestration.threads.find((item) => item.id === id);
                  if (thread)
                    void handleOpenOrchestrationThread(thread).catch((error: unknown) =>
                      toast(String(error), "error"),
                    );
                }}
                beforeMutation={() => {
                  const checkout = activeHistoryDir ?? daemon.projectPath;
                  if (
                    checkout === daemon.projectPath &&
                    (Object.values(pendingSourceWritesRef.current).some(Boolean) ||
                      Object.keys(failedSourceWrites).length)
                  ) {
                    throw new Error("Wait for the editor to finish saving");
                  }
                  if (
                    projectThreads.some(
                      (thread) =>
                        (thread.workspacePath ?? thread.projectPath) === checkout &&
                        (thread.status === "running" || thread.status === "waiting_input"),
                    )
                  ) {
                    throw new Error("Wait for active agent turns in this checkout to finish");
                  }
                }}
                onFilesChanged={() => {
                  if (!isViewingWorktreeHistory) {
                    void daemon.refreshFiles();
                    void daemon.refreshGitStatus();
                  } else {
                    void refreshWorktreeStatus().catch((error: unknown) =>
                      toast(String(error), "error"),
                    );
                  }
                }}
                commitDiffPanel={
                  <div className="flex-1 min-w-0 min-h-0 flex flex-col ox-frame overflow-hidden bg-panel">
                    {historyDiffPreview ? (
                      <>
                        <div className="h-10 px-4 border-b border-border flex items-center justify-between gap-2 shrink-0">
                          <div className="min-w-0 flex items-center gap-2">
                            <span className="text-[12.5px] font-mono font-medium truncate">
                              {historyDiffPreview.path}
                            </span>
                            <span className="text-[11px] text-muted shrink-0">
                              {historyDiffPreview.staged ? "Staged" : "Working tree"}
                            </span>
                          </div>
                          {!isViewingWorktreeHistory && (
                            <button
                              type="button"
                              onClick={() => {
                                setWorkspaceView("write");
                                void handleFileSelect(historyDiffPreview.path);
                              }}
                              className="btn btn-secondary btn-sm h-7 px-2.5 text-[11.5px] shrink-0"
                            >
                              Open in Write
                            </button>
                          )}
                        </div>
                        <div className="flex-1 min-h-0 overflow-hidden">
                          {renderGitDiffContent(historyDiffPreview, parsedHistoryDiff)}
                        </div>
                      </>
                    ) : historyCommitDiff ? (
                      <>
                        <div className="px-4 py-2.5 border-b border-border flex items-center justify-between gap-3 shrink-0">
                          <div className="min-w-0">
                            <div className="text-[14px] font-semibold text-foreground truncate">
                              {historyCommitDiff.entry.message}
                            </div>
                            <div className="text-[11.5px] font-mono text-muted truncate mt-0.5">
                              {historyCommitDiff.entry.shortHash} · {historyCommitDiff.entry.author}{" "}
                              · {formatCheckpointTime(historyCommitDiff.entry.date)}
                            </div>
                          </div>
                        </div>
                        <div className="flex-1 min-h-0 overflow-hidden">
                          {historyCommitDiff.isLoading ? (
                            <EditorSkeleton className="h-full" />
                          ) : historyCommitDiff.error ? (
                            <div className="h-full flex items-center justify-center px-6 text-xs text-muted">
                              Failed to load commit diff: {historyCommitDiff.error}
                            </div>
                          ) : !historyCommitDiff.content.trim() ? (
                            <div className="h-full flex items-center justify-center px-6 text-xs text-muted">
                              No textual diff available for this commit.
                            </div>
                          ) : (
                            <MonacoEditor
                              onToggleSidebar={toggleSidebar}
                              content={historyCommitDiff.content}
                              readOnly
                              onContentChange={() => {}}
                              language="diff"
                              editorSettings={editorSettings.settings}
                              editorTheme={editorSettings.editorTheme}
                              className="h-full"
                            />
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="h-full flex items-center justify-center text-xs text-muted">
                        Select a commit or changed file to inspect its diff.
                      </div>
                    )}
                  </div>
                }
              />
            </div>
          )}
      </main>

      {daemon.projectPath && !showUsageDashboard && !showHomeWorkspace && (
        <StatusBar
          workspaceView={workspaceMode === "chat" ? "agents" : workspaceView}
          isSaving={isSaving}
          hasSaveError={Object.keys(failedSourceWrites).length > 0}
          gitStatus={gitStatus}
          compileStatus={latexCompiler.compileStatus}
          lastCompileDurationMs={latexCompiler.lastCompileDurationMs}
          compiler={
            latexCompiler.compileStatus === "idle"
              ? latexSettings.settings.compiler
              : (latexCompiler.lastResult?.compiler ?? latexSettings.settings.compiler)
          }
          errorCount={latexCompiler.diagnostics.filter((d) => d.severity === "error").length}
          warningCount={latexCompiler.diagnostics.filter((d) => d.severity !== "error").length}
          selectedFile={selectedFile}
          isTextFile={workspaceView === "write" && Boolean(selectedFile) && !binaryPreviewUrl}
          cursorPosition={cursorPosition}
          wordCount={wordCount.words}
          agentSummary={{
            total: projectThreads.length,
            running: runningThreads,
            waiting: waitingThreads,
            scheduled: 0,
          }}
          cacheSummaryLabel={
            todayCachePercent != null ? `Cache ${todayCachePercent}% of input today` : null
          }
        />
      )}

      <CommandPalette
        open={showCommandPalette}
        onClose={closePalette}
        files={topBar.project ? allRelativeFiles : []}
        labels={topBar.project ? texLabels : []}
        bibEntries={topBar.project ? bibEntries : []}
        diagnostics={topBar.project ? latexCompiler.diagnostics : []}
        onOpenFile={(filePath, line) => {
          changeWorkspaceMode("ide");
          activateWorkspaceTab("write");
          void handleFileSelect(filePath).then(() => {
            if (line && line > 0) setPendingGoToLine(line);
          });
        }}
        actions={paletteActions}
      />

      {showCloneDialog && (
        <InputDialog
          title="Clone from Git"
          placeholder="Repository URL"
          onConfirm={(url) => void handleCloneProject(url)}
          onCancel={() => setShowCloneDialog(false)}
          validator={(input) => {
            const url = input.trim();
            if (!url) return "Enter a repository URL";
            if (/^file:/i.test(url)) {
              return "Local file URLs are unavailable for cloning. Enter a remote Git URL.";
            }
            return null;
          }}
        />
      )}

      {pullRequestDraft && (
        <InputDialog
          title="Commit staged changes and open a pull request"
          placeholder="Commit message"
          onConfirm={(message) => {
            setPullRequestDraft(null);
            void handlePublishBranch(pullRequestDraft, message.trim()).catch((error: unknown) =>
              toast(String(error), "error"),
            );
          }}
          onCancel={() => setPullRequestDraft(null)}
          validator={(message) => (message.trim() ? null : "Enter a commit message")}
        />
      )}

      {createDialog && (
        <InputDialog
          title={createDialog.type === "file" ? "New File" : "New Folder"}
          placeholder={createDialog.type === "file" ? "file.tex" : "folder"}
          onConfirm={handleCreateConfirm}
          onCancel={() => setCreateDialog(null)}
          validator={validateFileName}
        />
      )}

      <LaTeXSettingsDialog
        key={showLatexSettings ? settingsInitialTab : "closed"}
        open={showLatexSettings}
        onClose={() => setShowLatexSettings(false)}
        settings={latexSettings.settings}
        onUpdateSettings={latexSettings.updateSettings}
        legacyBuildSettings={latexSettings.legacyBuildSettings}
        compilersStatus={latexCompiler.compilersStatus}
        onCleanAuxFiles={async () => {
          const removed = await latexCompiler.cleanAuxFiles();
          toast(
            removed.length > 0
              ? `Removed ${removed.length} auxiliary file(s)`
              : "No auxiliary files to clean",
            "success",
          );
        }}
        editorSettings={editorSettings.settings}
        onUpdateEditorSettings={editorSettings.updateSettings}
        texFiles={texFiles}
        agentSettings={agentSettings.settings}
        onUpdateAgentSettings={agentSettings.updateSettings}
        onUpdateCustomProvider={agentSettings.updateCustomProvider}
        agentProviders={agent.providers}
        onEnsureAgentProviders={ensureProviders}
        onRefreshAgentProviders={agent.refreshProviders}
        agentProvidersLoading={agent.loadingProviders}
        initialTab={settingsInitialTab}
      />

      {mainFileDetectionResult && (
        <MainFileSelectionDialog
          open={showMainFileDialog}
          detectionResult={mainFileDetectionResult}
          onSelect={handleMainFileSelect}
          onCancel={handleMainFileDialogCancel}
        />
      )}

      {showGitHubPublishDialog && (
        <GitHubPublishDialog
          defaultRepoName={
            daemon.projectPath ? pathSync.basename(daemon.projectPath) : "my-project"
          }
          onPublish={handleGitHubPublish}
          onCancel={() => {
            setShowGitHubPublishDialog(false);
            setGhPublishError(null);
          }}
          isCreating={daemon.isCreatingRepo}
          error={ghPublishError}
        />
      )}
    </div>
  );
}

function AgentPanelSkeleton() {
  return (
    <div className="flex flex-col bg-panel h-full">
      <div className="flex items-center justify-between px-3 py-2.5 border-b border-border">
        <div className="flex items-center gap-2">
          <div className="size-2 rounded-full bg-sunken animate-pulse" />
          <div className="h-4 w-24 rounded-md bg-sunken animate-pulse" />
        </div>
        <div className="h-6 w-12 rounded-md bg-sunken animate-pulse" />
      </div>
      <div className="flex-1 p-4 space-y-4">
        {[1, 2, 3].map((i) => (
          <div key={i} className="space-y-2">
            <div
              className="h-3.5 rounded-md bg-subtle animate-pulse"
              style={{ width: `${60 + i * 10}%` }}
            />
            <div
              className="h-3.5 rounded-md bg-subtle animate-pulse"
              style={{ width: `${40 + i * 10}%` }}
            />
          </div>
        ))}
      </div>
      <div className="p-3">
        <div className="h-20 rounded-[14px] bg-subtle border border-border animate-pulse" />
      </div>
    </div>
  );
}
