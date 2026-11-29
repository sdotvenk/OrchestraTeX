"use client";

import {
  ArrowClockwise,
  Broom,
  CaretDown,
  CaretLeft,
  CaretRight,
  Check,
  Crosshair,
  DotsThree,
  DownloadSimple,
  FilePdf,
  GearSix,
  Sparkle,
  SpinnerGap,
  Stop,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import type { CommentMarker } from "@/lib/comments/markers";
import {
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
import { type PdfHighlightTarget, PdfViewer, type PdfViewerControls } from "./pdf-viewer";
import { ProposalPreviewControls } from "./proposal-preview-controls";

interface LivePdfPreviewProps {
  proposal: { data: Uint8Array; id: string } | null;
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
  onTexpressoPage: (page: number) => void;
  onTexpressoPaint: (generation: number) => void;
  onToggleLive: () => void;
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
  onFixDiagnosticsWithAi: (diags: LatexDiagnostic[]) => void;
  onOpenBuildActivity?: (tab: "problems" | "build-log") => void;
  enableComments?: boolean;
  onClose: () => void;
}

export const LivePdfPreview = memo(function LivePdfPreview({
  proposal,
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
  onTexpressoPaint,
  onToggleLive,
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
  const [fitMenuOpen, setFitMenuOpen] = useState(false);
  const [pdfState, setPdfState] = useState<{
    currentPage: number;
    numPages: number;
    fitMode: "custom" | "width" | "page";
    scale: number;
  }>({ currentPage: 1, numPages: 0, fitMode: "width", scale: 1 });
  const pdfControlRef = useRef<PdfViewerControls | null>(null);
  const fitMenuRef = useRef<HTMLDivElement>(null);
  const fitMenuButton = useRef<HTMLButtonElement>(null);
  const fitMenuId = useId();
  const compileMenuId = useId();
  const compileMenuRef = useRef<HTMLDivElement>(null);
  const compileMenuButton = useRef<HTMLButtonElement>(null);
  const logEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!compileMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (compileMenuRef.current && !compileMenuRef.current.contains(event.target as Node)) {
        setCompileMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && compileMenuRef.current?.contains(document.activeElement)) {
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
    void invoke<ArrayBuffer>("read_file_bytes", { path: target.path }).then(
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

  const closeFitMenu = useCallback(() => {
    setFitMenuOpen(false);
    fitMenuButton.current?.focus();
  }, []);

  useEffect(() => {
    if (!fitMenuOpen) return;
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !fitMenuRef.current?.contains(event.target)) {
        setFitMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && fitMenuRef.current?.contains(document.activeElement)) {
        event.stopPropagation();
        closeFitMenu();
      }
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [closeFitMenu, fitMenuOpen]);

  const previewState = texpressoPreview.state;
  const isDraft = !imageMode && displayedArtifact?.mode === "draft";
  const usesLiveRenderer = texpressoEnabled && liveEnabled && !showingProposal;
  const previewLabel = usesLiveRenderer
    ? imageMode
      ? "Current"
      : previewState?.stale
        ? "Out of date"
        : isDraft
          ? "Draft"
          : "Standard"
    : !showingProposal && isDraft
      ? "Draft"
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
  const canSync = displayedArtifact && !imageMode && !showingProposal;
  const canExport = pdfPath && !showingProposal;
  const viewActions = [
    ...(canZoom
      ? [
          { label: "Fit width", run: () => pdfControlRef.current?.setFitWidth() },
          { label: "Fit page", run: () => pdfControlRef.current?.setFitPage() },
          { label: "Zoom in", run: () => pdfControlRef.current?.zoomIn() },
          { label: "Zoom out", run: () => pdfControlRef.current?.zoomOut() },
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
      visibility: "@[410px]:hidden",
      disabled: !canSync,
    },
    {
      label: "Export PDF",
      run: () => void handleDownloadPdf(),
      visibility: "@[410px]:hidden",
      disabled: !canExport,
    },
    {
      label: liveEnabled ? "Turn live preview off" : "Turn live preview on",
      run: onToggleLive,
      visibility: "@[340px]:hidden",
    },
  ];

  return (
    <div className="h-full w-full flex flex-col bg-stage min-w-0">
      {enableComments && (
        <div className="flex items-center gap-2 px-2 py-1 bg-panel border-b border-border">
          <button
            type="button"
            className="btn btn-secondary btn-sm shrink-0"
            aria-pressed={commentMode}
            disabled={imageMode || showingProposal}
            title={imageMode ? "switch to PDF to comment" : undefined}
            onClick={() => setCommentMode((value) => !value)}
          >
            {commentMode ? "Cancel comment" : "Comment"}
          </button>
          {commentMode && (
            <span
              className="min-w-0 truncate text-xs text-muted"
              title="Click a location in the PDF"
            >
              Click a location in the PDF
            </span>
          )}
        </div>
      )}
      {proposal && (
        <ProposalPreviewControls
          view={proposalView}
          onView={onProposalView}
          onClose={onCloseProposal}
        />
      )}
      {/* Unified 44px PDF Header Strip */}
      <div className="@container h-11 px-2.5 border-b border-border bg-bg flex items-center gap-1.5 shrink-0">
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          {compileStatus === "compiling" ? (
            <button
              type="button"
              onClick={onStopCompile}
              className="h-7 px-2.5 rounded-lg bg-error-bg text-error hover:brightness-95 text-[12px] font-medium inline-flex items-center gap-1.5 shrink-0 transition-all"
              title="Stop compilation (⌘.)"
            >
              <Stop className="size-3.5" weight="fill" aria-hidden="true" />
              <span>Stop</span>
            </button>
          ) : (
            <div
              ref={compileMenuRef}
              className="relative inline-flex items-center shrink-0 rounded-lg whitespace-nowrap"
            >
              <button
                type="button"
                disabled={!projectPath}
                onClick={onCompile}
                className="h-7 pl-2.5 pr-2 rounded-l-lg border-[1.5px] border-r-0 border-primary bg-primary text-primary-text hover:bg-primary-hover disabled:opacity-40 text-[12.5px] font-semibold inline-flex items-center gap-1.5 transition-colors"
                title="Recompile PDF (Cmd/Ctrl+Shift+B)"
                aria-label="Recompile PDF"
              >
                <ArrowClockwise className="size-3.5" aria-hidden="true" />
                <span className="hidden @[290px]:inline">Recompile</span>
                <span className="hidden @[215px]:inline @[290px]:hidden">Compile</span>
              </button>
              <span
                className="w-px h-4 bg-[var(--primary-text)]/20 self-center shrink-0"
                aria-hidden="true"
              />
              <button
                type="button"
                ref={compileMenuButton}
                disabled={!projectPath}
                onClick={() => setCompileMenuOpen((prev) => !prev)}
                aria-expanded={compileMenuOpen}
                aria-controls={compileMenuOpen ? compileMenuId : undefined}
                aria-label="Compile options"
                className="h-7 w-[28px] px-0 rounded-r-lg border-[1.5px] border-l-0 border-primary bg-primary text-primary-text hover:bg-primary-hover disabled:opacity-40 inline-flex items-center justify-center transition-colors"
              >
                <CaretDown className="size-3" aria-hidden="true" />
              </button>

              {compileMenuOpen && (
                <div
                  id={compileMenuId}
                  role="menu"
                  aria-label="Compile options"
                  className="ox-popover absolute left-0 top-full mt-1.5 w-[264px] p-1.5 z-50 text-[12.5px]"
                >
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
                  <button
                    type="button"
                    role="menuitem"
                    disabled
                    onClick={() => {
                      setCompileMenuOpen(false);
                      onStopCompile();
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md text-left flex items-center justify-between text-foreground hover:bg-subtle disabled:opacity-45 transition-colors"
                  >
                    <span>Stop compilation</span>
                    <span className="font-mono text-[11px] text-muted">⌘.</span>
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
          )}

          {compileStatus === "compiling" ? (
            <span
              className="inline-flex min-w-0 h-6 items-center gap-1.5 rounded-full bg-subtle px-2 text-[11.5px] text-muted"
              title="Compiling…"
            >
              <SpinnerGap className="size-3 animate-spin shrink-0" aria-hidden="true" />
              <span className="truncate">Compiling…</span>
            </span>
          ) : compileStatus === "error" || errorDiags.length > 0 ? (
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
              className="inline-flex min-w-0 h-7 items-center gap-1 rounded-full bg-error-bg border border-[var(--danger-line)] px-2 text-[11px] text-error font-medium whitespace-nowrap transition-colors"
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
          {previewLabel && (imageMode || displayedArtifact) && (
            <span className="badge min-w-0 gap-1.5 whitespace-nowrap" title={previewDetail}>
              <span
                className={`size-1.5 shrink-0 rounded-full ${imageMode ? "bg-[var(--ok)]" : previewState?.stale && usesLiveRenderer ? "bg-[var(--warn)]" : "bg-current"}`}
                aria-hidden="true"
              />
              <span className="min-w-0 truncate">{previewLabel}</span>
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
          <div ref={fitMenuRef} className={`relative ${canZoom ? "" : "@[500px]:hidden"}`}>
            <button
              ref={fitMenuButton}
              type="button"
              onClick={() => setFitMenuOpen((open) => !open)}
              className="h-7 min-w-7 px-1.5 @[410px]:px-2 rounded-md inline-flex items-center justify-center text-xs text-foreground hover:bg-subtle whitespace-nowrap"
              aria-expanded={fitMenuOpen}
              aria-controls={fitMenuOpen ? fitMenuId : undefined}
              aria-label="PDF view options"
              title="PDF view options"
            >
              <DotsThree
                className={`size-4 ${canZoom ? "@[410px]:hidden" : ""}`}
                weight="bold"
                aria-hidden="true"
              />
              <span className={canZoom ? "hidden @[410px]:inline" : "hidden"}>
                {pdfState.fitMode === "width"
                  ? "Fit width"
                  : pdfState.fitMode === "page"
                    ? "Fit page"
                    : `${Math.round(pdfState.scale * 100)}%`}
              </span>
            </button>
            {fitMenuOpen && (
              <div
                id={fitMenuId}
                className="ox-popover absolute right-0 top-full mt-1 w-40 p-1 z-50 text-xs flex flex-col gap-0.5"
              >
                {canNavigate && (
                  <span className="px-2 py-1 text-muted tabular-nums whitespace-nowrap @[500px]:hidden">
                    Page {currentPage} of {pdfState.numPages}
                  </span>
                )}
                {viewActions.map(({ label, run, disabled, visibility }) => (
                  <button
                    key={label}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      run();
                      closeFitMenu();
                    }}
                    className={`w-full px-2 h-7 rounded text-left whitespace-nowrap hover:bg-subtle text-foreground disabled:opacity-40 ${visibility ?? ""}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={!canSync}
            onClick={onForwardSync}
            className="hidden @[410px]:inline-flex size-7 rounded-lg items-center justify-center text-muted hover:bg-subtle disabled:opacity-40"
            title="Sync from cursor position to PDF"
            aria-label="Forward sync to PDF"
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
                  Open log
                </button>
                <button
                  type="button"
                  onClick={() => onFixDiagnosticsWithAi(errorDiags)}
                  className="btn btn-primary btn-sm"
                >
                  <Sparkle className="size-3" aria-hidden="true" />
                  <span>Fix with Claude</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {proposal && proposalView === "proposed" ? (
          <div className="flex-1 min-h-0">
            <PdfViewer
              pdfData={proposal.data}
              artifactId={proposal.id}
              hideToolbar
              onStateChange={setPdfState}
              controlRef={pdfControlRef}
            />
          </div>
        ) : imagePage ? (
          <div className="flex-1 min-h-0 overflow-auto p-4">
            {/* The backend supplies an in-memory data URL for the current rendered page. */}
            {/* biome-ignore lint/performance/noImgElement: dynamic Tauri image data cannot use Next image optimization. */}
            <img
              src={imagePage.dataUrl}
              alt={`TeXpresso preview page ${imagePage.page + 1}`}
              className="block w-full h-auto mx-auto"
              onLoad={() => onTexpressoPaint(imagePage.generation)}
            />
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
                Could not open the updated PDF.
              </div>
            )}
          </div>
        ) : compileStatus === "error" ? (
          <div className="flex-1 min-h-0" />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center space-y-3">
            <FilePdf className="size-10 text-muted-foreground opacity-60" aria-hidden="true" />
            {loadError ? (
              <div className="text-xs font-mono text-error max-w-xs break-words">{loadError}</div>
            ) : compileStatus === "compiling" ? (
              <div className="space-y-1">
                <div className="text-[13px] font-medium text-foreground-strong">
                  Compiling <span className="font-mono">{mainFile}</span>...
                </div>
                <p className="text-xs text-muted">
                  Preview will appear as soon as the build finishes.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5 max-w-xs">
                <div className="text-[13.5px] font-semibold text-foreground-strong">
                  Live PDF preview
                </div>
                <p className="text-xs text-muted">
                  {mainFile
                    ? `Compile ${mainFile} to start live preview and SyncTeX.`
                    : "Select a main .tex file to compile and preview."}
                </p>
              </div>
            )}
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
                  <span>Fix with Agent</span>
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
