"use client";

import {
  Broom,
  CaretLeft,
  CaretRight,
  ChatCircle,
  Check,
  Crosshair,
  DownloadSimple,
  FilePdf,
  GearSix,
  Sparkle,
  SpinnerGap,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { memo, useEffect, useId, useRef, useState } from "react";
import { CheckoutChip } from "@/components/agent/checkout-choice";
import type { ProposalPreview } from "@/lib/agent/proposal";
import type { CommentMarker } from "@/lib/comments/markers";
import { isLiveEngineArtifact } from "@/lib/latex/live-engine";
import {
  mapTexpressoPoint,
  type TexpressoHighlight,
  type TexpressoPage,
  type TexpressoPreview,
  type TexpressoStatus,
  texpressoImageMode,
} from "@/lib/latex/texpresso-preview";
import type {
  CompilationResult,
  CompilationStatus,
  CompileOutputEvent,
  LaTeXCompiler,
  LaTeXCompilersStatus,
  LatexDiagnostic,
  LatexPreviewArtifact,
} from "@/lib/latex/types";
import { PdfViewOptions } from "./pdf-view-options";
import { type PdfHighlightTarget, PdfViewer, type PdfViewerControls } from "./pdf-viewer";
import { ProposalPreviewControls } from "./proposal-preview-controls";

interface LivePdfPreviewProps {
  proposal: ProposalPreview | null;
  proposalAction: "accepting" | "revising" | null;
  onAcceptProposal: () => void;
  onReviseProposal: (feedback: string) => void;
  proposalView: "current" | "proposed";
  onProposalView: (view: "current" | "proposed") => void;
  onCloseProposal: () => void;
  projectPath: string | null;
  mainFile: string | null;
  pdfPath: string | null;
  candidate: LatexPreviewArtifact | null;
  displayedArtifact: LatexPreviewArtifact | null;
  canDisplayArtifact: (artifact: LatexPreviewArtifact) => boolean;
  onDisplayed: (artifact: LatexPreviewArtifact) => void;
  liveEnabled: boolean;
  texpressoEnabled: boolean;
  texpressoStatus: TexpressoStatus | null;
  texpressoPreview: TexpressoPreview;
  texpressoHighlight: TexpressoHighlight | null;
  onTexpressoClick: (page: TexpressoPage, x: number, y: number) => void;
  onTexpressoPage: (page: number) => void;
  onTexpressoPaint: (generation: number) => void;
  onToggleLive: () => void;
  /** Built-in XeLaTeX engine: "preparing" while it downloads TeX files and builds its format. */
  liveEngineStatus?: "idle" | "preparing" | "running";
  /** Why the built-in engine is not running, when it should be. */
  liveEngineNotice?: string | null;
  /** Milliseconds from the last edit to its live preview appearing. */
  liveLatencyMs?: number | null;
  compileStatus: CompilationStatus;
  compileLog: CompileOutputEvent[];
  diagnostics: LatexDiagnostic[];
  lastResult: CompilationResult | null;
  lastCompileDurationMs: number | null;
  autoCompile: boolean;
  autoCompileDebounceMs?: number;
  staleAgentEdits?: number;
  compiler?: LaTeXCompiler;
  compilersStatus?: LaTeXCompilersStatus | null;
  shellEscape?: boolean;
  highlightTarget?: PdfHighlightTarget | null;
  commentMarkers?: CommentMarker[];
  onCommentMarkerClick?: (id: string) => void;
  onCompile: () => void;
  onStopCompile: () => void;
  onToggleAutoCompile: () => void;
  onChangeCompiler?: (compiler: LaTeXCompiler) => void;
  onToggleShellEscape?: () => void;
  onSelectMainFile?: () => void;
  onOpenBuildSettings?: () => void;
  onCleanAuxFiles: () => void;
  onForwardSync: () => void;
  onSynctexClick: (
    pdfPath: string,
    page: number,
    x: number,
    y: number,
    addComment: boolean,
  ) => void;
  onJumpToDiagnostic: (diag: LatexDiagnostic) => void;
  hasBuildLog?: boolean;
  onFixDiagnosticsWithAi: (diags: LatexDiagnostic[]) => void;
  onOpenBuildActivity?: (tab: "problems" | "build-log") => void;
  enableComments?: boolean;
  onClose: () => void;
}

export const LivePdfPreview = memo(function LivePdfPreview({
  proposal,
  proposalAction,
  onAcceptProposal,
  onReviseProposal,
  proposalView,
  onProposalView,
  onCloseProposal,
  projectPath,
  mainFile,
  pdfPath,
  candidate,
  displayedArtifact,
  canDisplayArtifact,
  onDisplayed,
  liveEnabled,
  texpressoEnabled,
  texpressoStatus,
  texpressoPreview,
  onTexpressoPage,
  texpressoHighlight,
  onTexpressoClick,
  onTexpressoPaint,
  onToggleLive,
  liveEngineStatus = "idle",
  liveEngineNotice = null,
  liveLatencyMs = null,
  compileStatus,
  compileLog,
  diagnostics,
  lastResult,
  lastCompileDurationMs: _lastCompileDurationMs,
  autoCompile,
  autoCompileDebounceMs = 800,
  staleAgentEdits = 0,
  compiler = "pdflatex",
  compilersStatus = null,
  shellEscape = false,
  highlightTarget,
  commentMarkers,
  onCommentMarkerClick,
  onCompile,
  onStopCompile,
  onToggleAutoCompile,
  onChangeCompiler,
  onToggleShellEscape,
  onSelectMainFile,
  onOpenBuildSettings,
  onCleanAuxFiles,
  onForwardSync,
  onSynctexClick,
  onJumpToDiagnostic,
  onFixDiagnosticsWithAi,
  hasBuildLog,
  onOpenBuildActivity,
  enableComments = false,
  onClose: _onClose,
}: LivePdfPreviewProps) {
  const [commentMode, setCommentMode] = useState(false);
  const showingProposal = !!proposal && proposalView === "proposed";
  const imageMode = texpressoImageMode(
    texpressoEnabled && liveEnabled,
    !!texpressoStatus?.available,
    texpressoPreview,
  );
  const imagePage = imageMode ? texpressoPreview.page : null;
  const canImageSync = imageMode && !!texpressoStatus?.synctexPrecision;
  const imageTargetRef = useRef<HTMLSpanElement>(null);
  const targetNonce = texpressoHighlight?.nonce;
  const imagePoint =
    imagePage &&
    texpressoHighlight?.generation === imagePage.generation &&
    texpressoHighlight.revision === imagePage.revision &&
    texpressoHighlight.page === imagePage.page
      ? mapTexpressoPoint(
          texpressoHighlight.x,
          texpressoHighlight.y,
          imagePage.bounds,
          [0, 0, 100, 100],
        )
      : null;
  const hasImagePoint = imagePoint !== null;
  useEffect(() => {
    if (hasImagePoint && targetNonce !== undefined) {
      imageTargetRef.current?.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }, [hasImagePoint, targetNonce]);
  useEffect(() => {
    if (imageMode) setCommentMode(false);
  }, [imageMode]);
  const [loaded, setLoaded] = useState<{ artifact: LatexPreviewArtifact; data: Uint8Array } | null>(
    null,
  );
  const target = candidate ?? displayedArtifact;
  const targetPath = target?.path;
  const [loadError, setLoadError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<"issues" | "log">("issues");
  const [compileMenuOpen, setCompileMenuOpen] = useState(false);
  const [pdfState, setPdfState] = useState<{
    currentPage: number;
    numPages: number;
    fitMode: "custom" | "width" | "page";
    scale: number;
  }>({ currentPage: 1, numPages: 0, fitMode: "width", scale: 1 });
  const pdfControlRef = useRef<PdfViewerControls | null>(null);
  const compileMenuId = useId();
  const compileMenuRef = useRef<HTMLDivElement>(null);
  const compileMenuButton = useRef<HTMLButtonElement>(null);
  const logEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!compileMenuOpen) return;
    compileMenuRef.current
      ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
      ?.focus();
    const handlePointerDown = (event: MouseEvent) => {
      if (compileMenuRef.current && !compileMenuRef.current.contains(event.target as Node)) {
        setCompileMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && compileMenuRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        setCompileMenuOpen(false);
        compileMenuButton.current?.focus();
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [compileMenuOpen]);

  const errorDiags = diagnostics.filter((d) => d.severity === "error");
  const warningDiags = diagnostics.filter((d) => d.severity !== "error");

  useEffect(() => {
    if (!target || targetPath === loaded?.artifact.path) return;
    let cancelled = false;
    setLoadError(null);
    const read = isLiveEngineArtifact(target)
      ? invoke<ArrayBuffer>("latex_live_engine_pdf")
      : invoke<ArrayBuffer>("read_file_bytes", { path: target.path });
    void read.then(
      (buffer) => {
        if (!cancelled && canDisplayArtifact(target)) {
          setLoaded({ artifact: target, data: new Uint8Array(buffer) });
        }
      },
      (error: unknown) => {
        if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [canDisplayArtifact, loaded?.artifact.path, target, targetPath]);

  useEffect(() => {
    if (compileStatus === "error" && (errorDiags.length > 0 || lastResult?.error)) {
      if (onOpenBuildActivity) {
        onOpenBuildActivity(errorDiags.length > 0 ? "problems" : "build-log");
      } else {
        setDrawerOpen(true);
        setDrawerTab(errorDiags.length > 0 ? "issues" : "log");
      }
    }
  }, [compileStatus, errorDiags.length, lastResult?.error, onOpenBuildActivity]);

  useEffect(() => {
    if (drawerOpen && drawerTab === "log" && compileLog.length > 0) {
      logEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [compileLog.length, drawerOpen, drawerTab]);

  const handleDownloadPdf = async () => {
    if (!pdfPath) return;
    await invoke("export_project_pdf", { sourcePath: pdfPath }).catch(console.error);
  };

  const mainFileName = mainFile ? (mainFile.split("/").pop() ?? mainFile) : "Select…";

  const previewState = texpressoPreview.state;
  const isDraft = !imageMode && displayedArtifact?.mode === "draft";
  const isLiveEngine = !imageMode && displayedArtifact?.mode === "live";
  const usesLiveRenderer = texpressoEnabled && liveEnabled && !showingProposal;
  const previewLabel = usesLiveRenderer
    ? imageMode
      ? "Current"
      : previewState?.stale
        ? "Showing previous preview"
        : isDraft
          ? "Draft"
          : "Standard"
    : !showingProposal && isDraft
      ? "Draft"
      : !showingProposal && isLiveEngine
        ? liveLatencyMs === null
          ? "Live"
          : `Live · ${formatLatency(liveLatencyMs)}`
        : null;
  const previewDetail = usesLiveRenderer
    ? imageMode
      ? "Live preview rendered by TeXpresso."
      : [
          previewState?.stale ? "Showing a previous PDF." : "Showing the compiled PDF.",
          previewState?.reason ?? texpressoStatus?.reason,
        ]
          .filter(Boolean)
          .join(" ")
    : isLiveEngine
      ? [
          "Live preview from the built-in XeLaTeX engine.",
          liveLatencyMs === null
            ? null
            : `Your last edit reached the preview in ${formatLatency(liveLatencyMs)}.`,
          "Press Compile for a full build with links, SyncTeX and an updated bibliography.",
        ]
          .filter(Boolean)
          .join(" ")
      : "Draft PDF. References update after the full build.";

  const canZoom = !imageMode && (displayedArtifact || showingProposal);
  const canNavigate = pdfState.numPages > 0 && compileStatus !== "error" && !errorDiags.length;
  const currentPage = imagePage ? imagePage.page + 1 : pdfState.currentPage;
  const hasPreviousPage = currentPage > 1;
  const hasNextPage = currentPage < pdfState.numPages;
  const goToPreviousPage = () => {
    if (imagePage) onTexpressoPage(imagePage.page - 1);
    else pdfControlRef.current?.prevPage();
  };
  const goToNextPage = () => {
    if (imagePage) onTexpressoPage(imagePage.page + 1);
    else pdfControlRef.current?.nextPage();
  };
  const canSync =
    !showingProposal && !isLiveEngine && (imageMode ? canImageSync : !!displayedArtifact);
  const canExport = pdfPath && !showingProposal;
  const viewActions = [
    ...(canZoom
      ? [
          { label: "Fit width", run: () => pdfControlRef.current?.setFitWidth() },
          { label: "Fit page", run: () => pdfControlRef.current?.setFitPage() },
          { label: "Zoom in", run: () => pdfControlRef.current?.zoomIn() },
          { label: "Zoom out", run: () => pdfControlRef.current?.zoomOut() },
          { label: "Reset to 100%", run: () => pdfControlRef.current?.resetZoom() },
        ]
      : []),
    ...(canNavigate && pdfState.numPages > 1
      ? [
          { label: "Previous page", run: goToPreviousPage, disabled: !hasPreviousPage },
          { label: "Next page", run: goToNextPage, disabled: !hasNextPage },
        ]
      : []),
    {
      label: "Sync from source",
      run: onForwardSync,
      disabled: !canSync,
    },
    {
      label: "Export PDF",
      run: () => void handleDownloadPdf(),
      disabled: !canExport,
    },
    {
      label: liveEnabled ? "Turn live preview off" : "Turn live preview on",
      run: onToggleLive,
    },
  ];

  return (
    <div className="h-full w-full flex flex-col bg-stage min-w-0">
      {proposal && (
        <ProposalPreviewControls
          key={proposal.previewId}
          view={proposalView}
          action={proposalAction}
          alreadyApplied={proposal.provenance.checkout === projectPath}
          onAccept={onAcceptProposal}
          onRevise={onReviseProposal}
          onView={onProposalView}
          onClose={onCloseProposal}
        />
      )}
      {showingProposal && proposal ? (
        <div
          className="h-6 shrink-0 truncate border-b border-border bg-panel px-2 text-xs leading-6 text-muted"
          title={`${proposal.provenance.checkout} · ${proposal.provenance.revision} · ${proposal.provenance.threadTitle} (${proposal.provenance.threadId})`}
        >
          {proposal.provenance.checkout === projectPath ? "Main project" : "Separate copy"}
          {" · "}
          {proposal.provenance.revision.slice(0, 8)}
          {" · "}
          {proposal.provenance.threadTitle}
        </div>
      ) : (
        displayedArtifact && (
          <div
            className="h-6 shrink-0 truncate border-b border-border bg-panel px-2 text-xs leading-6 text-muted"
            title={`${displayedArtifact.projectPath} · Source revision ${displayedArtifact.revision} · Editor`}
          >
            Main project · Source revision {displayedArtifact.revision} · Editor
          </div>
        )
      )}
      {/* PDF controls wrap when the preview pane is narrow. */}
      <div className="@container flex min-h-11 shrink-0 flex-wrap items-center gap-1 border-b border-border bg-bg px-2.5 py-1.5">
        <div className="contents">
          {projectPath && (
            <div className="flex shrink-0">
              <CheckoutChip
                separate={showingProposal && proposal?.provenance.checkout !== projectPath}
              />
            </div>
          )}
          {enableComments && (
            <button
              type="button"
              className="btn btn-primary btn-sm w-28 shrink-0 justify-center whitespace-nowrap"
              disabled={!projectPath}
              onClick={compileStatus === "compiling" ? onStopCompile : onCompile}
              title={compileStatus === "compiling" ? "Stop compilation" : "Compile PDF"}
              aria-label={compileStatus === "compiling" ? "Compiling, stop compilation" : undefined}
            >
              {compileStatus === "compiling" ? (
                <>
                  <SpinnerGap
                    className="size-3.5 animate-spin motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                  Compiling…
                </>
              ) : (
                "Compile"
              )}
            </button>
          )}
          <div
            ref={compileMenuRef}
            className="relative inline-flex shrink-0 items-center whitespace-nowrap"
          >
            <button
              type="button"
              ref={compileMenuButton}
              disabled={!projectPath}
              onClick={() => setCompileMenuOpen((prev) => !prev)}
              aria-expanded={compileMenuOpen}
              aria-controls={compileMenuOpen ? compileMenuId : undefined}
              aria-label="Compile options"
              title="Compile options"
              className="btn btn-ghost btn-icon size-7!"
            >
              <GearSix className="size-3.5" aria-hidden="true" />
            </button>

            {compileMenuOpen && (
              <div
                id={compileMenuId}
                role="menu"
                aria-label="Compile options"
                tabIndex={-1}
                onKeyDown={(event) => {
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
                  event.preventDefault();
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>(
                      "button:not(:disabled)",
                    ),
                  );
                  const index = buttons.indexOf(event.target as HTMLButtonElement);
                  const step = event.key === "ArrowDown" ? 1 : -1;
                  const next =
                    event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? buttons.length - 1
                        : (index + step + buttons.length) % buttons.length;
                  buttons[next]?.focus();
                }}
                className="ox-popover absolute left-0 top-full mt-1.5 w-[264px] p-1.5 z-50 text-[12.5px]"
              >
                {!enableComments && (
                  <button
                    type="button"
                    role="menuitem"
                    className="w-full rounded-md px-2 py-1.5 text-left hover:bg-subtle"
                    onClick={() => {
                      setCompileMenuOpen(false);
                      compileMenuButton.current?.focus();
                      if (compileStatus === "compiling") onStopCompile();
                      else onCompile();
                    }}
                  >
                    {compileStatus === "compiling" ? "Stop compilation" : "Compile PDF"}
                  </button>
                )}

                <div className="ox-sec px-2.5 pt-1.5 pb-1">Engine</div>
                {(
                  [
                    { id: "auto", label: "Auto", hint: "best installed" },
                    { id: "pdflatex", label: "pdfLaTeX" },
                    { id: "xelatex", label: "XeLaTeX" },
                    { id: "lualatex", label: "LuaLaTeX" },
                    { id: "latexmk", label: "latexmk", hint: "auto" },
                    { id: "tectonic", label: "Tectonic" },
                  ] as const
                ).map((eng) => {
                  const isAvailable =
                    eng.id === "auto" ? true : compilersStatus?.[eng.id]?.available !== false;
                  const isSelected = compiler === eng.id;
                  return (
                    <button
                      key={eng.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isSelected}
                      disabled={!isAvailable}
                      onClick={() => {
                        if (!isAvailable) return;
                        onChangeCompiler?.(eng.id);
                        setCompileMenuOpen(false);
                        compileMenuButton.current?.focus();
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-md text-left flex items-center justify-between transition-colors ${
                        !isAvailable
                          ? "opacity-45 cursor-not-allowed text-muted"
                          : isSelected
                            ? "bg-sunken text-foreground-strong font-medium"
                            : "text-foreground hover:bg-subtle"
                      }`}
                    >
                      <span>{eng.label}</span>
                      {!isAvailable ? (
                        <span className="text-[10.5px] text-muted">not found</span>
                      ) : isSelected ? (
                        <Check
                          className="size-3.5 shrink-0 text-foreground-strong"
                          aria-hidden="true"
                        />
                      ) : "hint" in eng && eng.hint ? (
                        <span className="text-[11px] text-muted">{eng.hint}</span>
                      ) : null}
                    </button>
                  );
                })}
                <div className="my-1 border-t border-border" />
                {onSelectMainFile && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCompileMenuOpen(false);
                      onSelectMainFile();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md text-left flex items-center justify-between text-foreground hover:bg-subtle transition-colors"
                  >
                    <span>Main document</span>
                    <span className="font-mono text-[11.5px] text-foreground-strong truncate max-w-[120px]">
                      {mainFileName} ▸
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    onToggleAutoCompile();
                    setCompileMenuOpen(false);
                    compileMenuButton.current?.focus();
                  }}
                  className="w-full px-2.5 py-1.5 rounded-md text-left flex items-center justify-between text-foreground hover:bg-subtle transition-colors"
                >
                  <span>Auto-compile</span>
                  <span className="text-[11.5px] text-foreground-strong">
                    {autoCompile ? `On · ${autoCompileDebounceMs} ms` : "Off"}
                  </span>
                </button>
                {onToggleShellEscape && compiler !== "tectonic" && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={shellEscape}
                    onClick={() => {
                      onToggleShellEscape();
                      setCompileMenuOpen(false);
                      compileMenuButton.current?.focus();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md text-left flex items-center justify-between text-foreground hover:bg-subtle transition-colors"
                  >
                    <span>Shell escape</span>
                    <span className="text-[11.5px] text-foreground-strong">
                      {shellEscape ? "On" : "Off"}
                    </span>
                  </button>
                )}
                <div className="my-1 border-t border-border" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setCompileMenuOpen(false);
                    compileMenuButton.current?.focus();
                    onCleanAuxFiles();
                  }}
                  className="w-full px-2.5 py-1.5 rounded-md text-left flex items-center gap-2 text-foreground hover:bg-subtle transition-colors"
                >
                  <Broom className="size-3.5 text-muted" aria-hidden="true" />
                  <span>Clean auxiliary files</span>
                </button>

                {onOpenBuildSettings && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCompileMenuOpen(false);
                      onOpenBuildSettings();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md text-left flex items-center gap-2 text-foreground hover:bg-subtle transition-colors"
                  >
                    <GearSix className="size-3.5 text-muted" aria-hidden="true" />
                    <span>Build settings…</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {compileStatus !== "compiling" && (compileStatus === "error" || errorDiags.length > 0) ? (
            <button
              type="button"
              onClick={() => {
                if (onOpenBuildActivity) {
                  onOpenBuildActivity("problems");
                  return;
                }
                setDrawerOpen((p) => !p);
                setDrawerTab("issues");
              }}
              className="inline-flex h-7 min-w-0 max-w-full items-center gap-1 rounded-full bg-error-bg border border-[var(--danger-line)] px-2 text-[11px] text-error font-medium whitespace-nowrap transition-colors"
              title={`Build failed · ${errorDiags.length} ${errorDiags.length === 1 ? "error" : "errors"}. Open Problems.`}
            >
              <WarningCircle className="size-3.5 shrink-0" weight="fill" aria-hidden="true" />
              <span className="tabular-nums truncate">
                Build failed · {errorDiags.length} {errorDiags.length === 1 ? "error" : "errors"}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            onClick={onToggleLive}
            className="hidden @[340px]:inline-flex h-7 items-center gap-1.5 whitespace-nowrap text-[11.5px] text-muted hover:text-foreground transition-colors shrink-0"
            title="Toggle live PDF preview"
            aria-pressed={liveEnabled}
          >
            <span
              className={`relative inline-block w-[22px] h-[12px] rounded-full transition-colors ${
                liveEnabled ? "bg-primary" : "bg-border-dark"
              }`}
              aria-hidden="true"
            >
              <span
                className={`absolute top-[2px] w-[8px] h-[8px] rounded-full bg-panel transition-transform ${
                  liveEnabled ? "right-[2px]" : "left-[2px]"
                }`}
              />
            </span>
            <span>Live</span>
          </button>
          {enableComments && (
            <button
              type="button"
              className="btn btn-ghost btn-icon size-7! shrink-0 aria-pressed:bg-accent-soft!"
              aria-pressed={commentMode}
              disabled={imageMode || showingProposal}
              aria-label={commentMode ? "Cancel comment" : "Add PDF comment"}
              title={commentMode ? "Click a location in the PDF, or cancel" : "Add PDF comment"}
              onClick={() => setCommentMode((value) => !value)}
            >
              <ChatCircle className="size-3.5" aria-hidden="true" />
            </button>
          )}
          {liveEngineStatus === "preparing" ? (
            <span
              role="status"
              className="badge min-w-0 max-w-full gap-1.5 whitespace-nowrap"
              title="The first live preview downloads the TeX files it needs and builds the XeLaTeX format. Later previews start instantly and work offline."
            >
              <span
                className="size-1.5 shrink-0 rounded-full bg-[var(--warn)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate">Preparing live engine…</span>
            </span>
          ) : liveEngineNotice ? (
            <span
              role="status"
              className="badge min-w-0 max-w-full gap-1.5 whitespace-nowrap text-error"
              title={liveEngineNotice}
            >
              <WarningCircle className="size-3.5 shrink-0" weight="fill" aria-hidden="true" />
              <span className="min-w-0 truncate">Live engine off</span>
            </span>
          ) : null}
          {previewLabel && (imageMode || displayedArtifact) && (
            <span
              className="badge min-w-0 max-w-full gap-1.5 whitespace-nowrap"
              title={previewDetail}
            >
              <span
                className={`size-1.5 shrink-0 rounded-full ${imageMode ? "bg-[var(--ok)]" : previewState?.stale && usesLiveRenderer ? "bg-[var(--warn)]" : "bg-current"}`}
                aria-hidden="true"
              />
              <span className="sr-only @[430px]:not-sr-only @[430px]:min-w-0 @[430px]:truncate">
                {previewLabel}
              </span>
            </span>
          )}
        </div>

        <div className="ml-auto flex items-center gap-0.5 shrink-0">
          {canNavigate && (
            <div className="hidden @[500px]:flex items-center gap-0.5">
              <button
                type="button"
                onClick={goToPreviousPage}
                disabled={!hasPreviousPage}
                className="size-7 rounded-md inline-flex items-center justify-center text-muted hover:bg-subtle disabled:opacity-40"
                aria-label="Previous page"
              >
                <CaretLeft className="size-3.5" aria-hidden="true" />
              </button>
              <span className="font-mono text-xs tabular-nums px-1 whitespace-nowrap">
                {currentPage} / {pdfState.numPages}
              </span>
              <button
                type="button"
                onClick={goToNextPage}
                disabled={!hasNextPage}
                className="size-7 rounded-md inline-flex items-center justify-center text-muted hover:bg-subtle disabled:opacity-40"
                aria-label="Next page"
              >
                <CaretRight className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          )}
          <PdfViewOptions
            compact
            fitMode={canZoom ? pdfState.fitMode : undefined}
            scale={pdfState.scale}
            items={viewActions.map(({ label, run, disabled }) => ({
              label,
              onClick: run,
              disabled,
              active:
                (label === "Fit width" && pdfState.fitMode === "width") ||
                (label === "Fit page" && pdfState.fitMode === "page"),
            }))}
          />
          <button
            type="button"
            disabled={!canSync}
            onClick={onForwardSync}
            className="hidden @[410px]:inline-flex size-7 rounded-lg items-center justify-center text-muted hover:bg-subtle disabled:opacity-40"
            title="Sync from cursor position to preview"
            aria-label="Forward sync to preview"
          >
            <Crosshair className="size-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={!canExport}
            onClick={() => void handleDownloadPdf()}
            className="hidden @[410px]:inline-flex size-7 rounded-lg items-center justify-center text-muted hover:bg-subtle disabled:opacity-40"
            title="Export PDF"
            aria-label="Download PDF"
          >
            <DownloadSimple className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Main PDF Body on Calm Drafting Mat */}
      <div className="relative flex-1 min-h-0 flex flex-col bg-stage">
        {!showingProposal &&
          displayedArtifact &&
          staleAgentEdits > 0 &&
          compileStatus !== "error" && (
            <button
              type="button"
              onClick={onCompile}
              className="absolute left-1/2 top-3 -translate-x-1/2 z-10 flex items-center gap-1.5 rounded-full border border-[var(--voice-claude-line)] bg-panel px-2.5 py-1 text-[11.5px] text-muted shadow-sm whitespace-nowrap max-w-[calc(100%-1rem)] hover:text-foreground transition-colors"
            >
              <span
                className="inline-block w-[7px] h-[7px] shrink-0 rounded-full bg-[var(--voice-claude-ink)]"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate">
                {staleAgentEdits} {staleAgentEdits === 1 ? "edit" : "edits"} since this build ·{" "}
                <span className="font-medium text-foreground-strong">⌘↵ to refresh</span>
              </span>
            </button>
          )}

        {compileStatus === "error" && !displayedArtifact && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center p-6">
            <div className="pointer-events-auto ox-frame w-full max-w-sm rounded-[12px] border border-[var(--danger-line)] bg-panel p-5 shadow-[var(--shadow-2)] space-y-3">
              <div className="flex items-start gap-2.5">
                <WarningCircle
                  className="size-4 text-error shrink-0 mt-0.5"
                  weight="fill"
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-[13.5px] font-semibold text-foreground-strong">
                    Build failed
                    {errorDiags.length > 0
                      ? ` · ${errorDiags.length} ${errorDiags.length === 1 ? "error" : "errors"}`
                      : ""}
                  </div>
                  <p className="text-[12px] font-mono text-error break-words line-clamp-4">
                    {errorDiags[0]?.message ?? lastResult?.error ?? "Compilation failed."}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    if (onOpenBuildActivity) {
                      onOpenBuildActivity("build-log");
                    } else {
                      setDrawerOpen(true);
                      setDrawerTab("log");
                    }
                  }}
                  className="btn btn-secondary btn-sm"
                >
                  Open build log
                </button>
                {(errorDiags.length > 0 || hasBuildLog) && (
                  <button
                    type="button"
                    onClick={() => onFixDiagnosticsWithAi(errorDiags)}
                    className="btn btn-secondary btn-sm"
                  >
                    <Sparkle className="size-3" aria-hidden="true" />
                    <span>Review with agent</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {proposal && proposalView === "proposed" ? (
          <div className="flex-1 min-h-0">
            <PdfViewer
              pdfData={proposal.data}
              artifactId={proposal.previewId}
              hideToolbar
              onStateChange={setPdfState}
              controlRef={pdfControlRef}
            />
          </div>
        ) : imagePage ? (
          <div className="flex-1 min-h-0 overflow-auto p-4">
            <button
              type="button"
              disabled={!canImageSync}
              className="relative block w-full enabled:cursor-crosshair"
              title={canImageSync ? "Click to jump to source" : undefined}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                const point = mapTexpressoPoint(
                  event.detail ? event.clientX : rect.left + rect.width / 2,
                  event.detail ? event.clientY : rect.top + rect.height / 2,
                  [rect.left, rect.top, rect.right, rect.bottom],
                  imagePage.bounds,
                );
                if (point) onTexpressoClick(imagePage, point.x, point.y);
              }}
            >
              {/* biome-ignore lint/performance/noImgElement: dynamic Tauri image data cannot use Next image optimization. */}
              <img
                src={imagePage.dataUrl}
                alt={`TeXpresso preview page ${imagePage.page + 1}`}
                className="block w-full h-auto mx-auto"
                onLoad={() => {
                  onTexpressoPaint(imagePage.generation);
                  imageTargetRef.current?.scrollIntoView({ block: "center", inline: "nearest" });
                }}
              />
              {imagePoint && (
                <span
                  ref={imageTargetRef}
                  aria-hidden="true"
                  className="pointer-events-none absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-accent bg-accent/20"
                  style={{ left: `${imagePoint.x}%`, top: `${imagePoint.y}%` }}
                />
              )}
            </button>
          </div>
        ) : loaded ? (
          <div className="flex-1 min-h-0">
            <PdfViewer
              commentMode={commentMode}
              pdfData={loaded.data}
              artifactId={loaded.artifact.path}
              canDisplay={(id) =>
                id === loaded.artifact.path && canDisplayArtifact(loaded.artifact)
              }
              onDisplayed={(id) => {
                if (id === loaded.artifact.path) onDisplayed(loaded.artifact);
              }}
              onLoadError={(_id, error) => setLoadError(error.message)}
              onArtifactSynctexClick={(...args) => {
                // PDF comments need a full build; source jumps work on live previews too.
                if (isLiveEngineArtifact(loaded.artifact) && args[4]) return;
                onSynctexClick(...args);
                if (args[4]) setCommentMode(false);
              }}
              highlightTarget={highlightTarget}
              commentMarkers={commentMarkers}
              onCommentMarkerClick={onCommentMarkerClick}
              hideToolbar
              onStateChange={setPdfState}
              controlRef={pdfControlRef}
            />
            {loadError && displayedArtifact && (
              <div
                className="absolute bottom-3 left-3 right-3 rounded-md border border-border bg-panel p-2 text-xs text-error"
                title={loadError}
              >
                Couldn’t open the PDF. Compile again.
              </div>
            )}
          </div>
        ) : compileStatus === "error" ? (
          <div className="flex-1 min-h-0" />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-3">
            <FilePdf className="size-10 text-muted-foreground opacity-60" aria-hidden="true" />
            {loadError ? (
              <div role="alert" className="max-w-xs text-xs text-error">
                Couldn’t open the PDF. Compile again.
              </div>
            ) : compileStatus !== "compiling" ? (
              <div className="max-w-xs text-[13.5px] font-semibold text-foreground-strong">
                Compile to preview the PDF
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Collapsible Bottom Issues & Raw Log Sheet */}
      {drawerOpen && !onOpenBuildActivity && (
        <div className="h-52 border-t border-border bg-panel flex flex-col shrink-0">
          <div className="px-3 py-1.5 border-b border-border bg-panel flex items-center justify-between gap-2">
            <div className="inline-flex p-0.5 rounded-lg bg-sunken gap-0.5">
              <button
                type="button"
                onClick={() => setDrawerTab("issues")}
                className={`px-2.5 py-0.5 rounded-md text-[11.5px] font-medium transition-colors ${
                  drawerTab === "issues"
                    ? "bg-panel text-foreground-strong shadow-xs"
                    : "text-muted hover:text-foreground"
                }`}
              >
                Issues ({errorDiags.length + warningDiags.length})
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab("log")}
                className={`px-2.5 py-0.5 rounded-md text-[11.5px] font-medium transition-colors ${
                  drawerTab === "log"
                    ? "bg-panel text-foreground-strong shadow-xs"
                    : "text-muted hover:text-foreground"
                }`}
              >
                Build log ({compileLog.length})
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              {errorDiags.length > 0 && (
                <button
                  type="button"
                  onClick={() => onFixDiagnosticsWithAi(errorDiags)}
                  className="btn btn-primary btn-sm h-6 px-2.5 text-[11px]"
                >
                  <Sparkle className="size-3" aria-hidden="true" />
                  <span>Review with agent</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                className="size-6 rounded-md inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle"
                aria-label="Close drawer"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
            {drawerTab === "issues" ? (
              diagnostics.length === 0 ? (
                <div className="text-xs text-muted py-6 text-center">
                  {lastResult?.error ? (
                    <span className="text-error font-mono">{lastResult.error}</span>
                  ) : (
                    "No LaTeX errors or warnings."
                  )}
                </div>
              ) : (
                diagnostics.map((d) => (
                  <div
                    key={`${d.severity}-${d.file}-${d.line}-${d.message}`}
                    className={`rounded-xl border px-3 py-2 flex items-start justify-between gap-2 text-xs ${
                      d.severity === "error"
                        ? "border-error/25 bg-error-bg/50"
                        : "border-border bg-subtle/50"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => onJumpToDiagnostic(d)}
                      className="text-left min-w-0 flex-1 group"
                    >
                      <div className="flex items-center gap-2 text-[11px]">
                        <span
                          className={`px-1.5 py-0.2 rounded-full font-medium capitalize ${
                            d.severity === "error"
                              ? "bg-error-bg text-error"
                              : "bg-warn-bg text-warn"
                          }`}
                        >
                          {d.severity}
                        </span>
                        <span className="font-mono text-accent group-hover:underline">
                          {d.file}
                          {d.line > 0 ? `:${d.line}` : ""}
                        </span>
                      </div>
                      <div className="text-[12px] text-foreground break-words mt-1 leading-snug">
                        {d.message}
                      </div>
                    </button>

                    {d.severity === "error" && (
                      <button
                        type="button"
                        onClick={() => onFixDiagnosticsWithAi([d])}
                        className="btn btn-secondary btn-sm h-6 px-2 text-[11px] shrink-0"
                        title="Send error to Agent"
                      >
                        <Sparkle className="size-3 text-accent" aria-hidden="true" />
                        <span>Fix</span>
                      </button>
                    )}
                  </div>
                ))
              )
            ) : (
              <div className="font-mono text-[11px] leading-relaxed space-y-0.5">
                {compileLog.length === 0 ? (
                  <div className="text-muted text-center py-6 font-sans text-xs">
                    No compile output captured yet.
                  </div>
                ) : (
                  compileLog.map((entry) => (
                    <div
                      key={entry.seq ?? entry.line}
                      className={
                        entry.is_error
                          ? "text-error whitespace-pre-wrap break-all"
                          : entry.is_warning
                            ? "text-warn whitespace-pre-wrap break-all"
                            : "text-muted whitespace-pre-wrap break-all"
                      }
                    >
                      {entry.line}
                    </div>
                  ))
                )}
                <div ref={logEndRef} />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

function formatLatency(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
