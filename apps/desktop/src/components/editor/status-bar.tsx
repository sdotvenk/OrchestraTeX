"use client";

import type { GitStatus } from "@orchestratex/shared";
import { GitBranchIcon } from "@phosphor-icons/react";
import type { CompilationStatus, LaTeXCompiler } from "@/lib/latex/types";

interface StatusBarProps {
  workspaceView: "write" | "agents" | "history";
  gitStatus: GitStatus | null;
  compileStatus: CompilationStatus;
  lastCompileDurationMs: number | null;
  lastBuildAt?: number | null;
  compiler: LaTeXCompiler;
  errorCount: number;
  warningCount: number;
  isSaving?: boolean;
  hasSaveError?: boolean;
  selectedFile?: string;
  isTextFile?: boolean;
  cursorPosition: { line: number; column: number };
  wordCount: number;
  activeThreadContext?: { providerLabel: string; percent: number } | null;
  agentSummary?: { total: number; running: number; waiting: number; scheduled: number };
  cacheSummaryLabel?: string | null;
  lastFetchLabel?: string | null;
}

const COMPILER_LABELS: Record<LaTeXCompiler, string> = {
  auto: "Auto",
  pdflatex: "pdfLaTeX",
  xelatex: "XeLaTeX",
  lualatex: "LuaLaTeX",
  latexmk: "latexmk",
  tectonic: "Tectonic",
};

function formatBuildTime(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function StatusBar({
  workspaceView,
  gitStatus,
  compileStatus,
  lastCompileDurationMs,
  lastBuildAt,
  compiler,
  errorCount,
  warningCount,
  isSaving,
  hasSaveError,
  selectedFile,
  isTextFile,
  cursorPosition,
  wordCount,
  activeThreadContext,
  agentSummary,
  cacheSummaryLabel,
  lastFetchLabel,
}: StatusBarProps) {
  const branchLabel = gitStatus?.branch
    ? `${gitStatus.branch}${gitStatus.ahead > 0 ? ` ↑${gitStatus.ahead}` : ""}${
        gitStatus.behind > 0 ? ` ↓${gitStatus.behind}` : ""
      }`
    : null;

  const statusDotClass =
    compileStatus === "compiling"
      ? "bg-warn animate-pulse"
      : compileStatus === "error" || errorCount > 0
        ? "bg-error"
        : compileStatus === "success"
          ? "bg-success"
          : "bg-muted-foreground";

  const buildTimePart = lastBuildAt != null ? ` ${formatBuildTime(lastBuildAt)}` : "";
  const buildText =
    compileStatus === "compiling"
      ? "Compiling…"
      : compileStatus === "error" || errorCount > 0
        ? `Build failed · ${errorCount} ${errorCount === 1 ? "error" : "errors"}, ${warningCount} ${warningCount === 1 ? "warning" : "warnings"}`
        : compileStatus === "success"
          ? `Built${buildTimePart}${lastCompileDurationMs != null ? ` · ${lastCompileDurationMs} ms` : ""} · ${COMPILER_LABELS[compiler]}`
          : COMPILER_LABELS[compiler];

  const isLatex = Boolean(selectedFile && /\.tex$/i.test(selectedFile));

  return (
    <footer className="@container h-6 shrink-0 flex items-center gap-2 px-3.5 text-[11.5px] text-muted border-t border-border bg-bg select-none overflow-hidden whitespace-nowrap">
      {branchLabel && (
        <span
          className="inline-flex items-center gap-1 min-w-0 max-w-[25%] font-mono text-[11px]"
          title={branchLabel}
        >
          <GitBranchIcon className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate">{branchLabel}</span>
        </span>
      )}

      <span
        role="status"
        className={hasSaveError ? "text-error" : isSaving ? undefined : "sr-only"}
      >
        {hasSaveError ? "Save failed" : isSaving ? "Saving…" : ""}
      </span>

      {workspaceView === "write" && (
        <>
          <span role="status" className="inline-flex min-w-0 items-center gap-1.5">
            <span className={`size-2 rounded-full shrink-0 ${statusDotClass}`} aria-hidden="true" />
            <span className="truncate" title={buildText}>
              {buildText}
            </span>
          </span>

          {compileStatus === "success" && warningCount > 0 && (
            <span className="hidden tabular-nums @[430px]:inline">
              {warningCount} {warningCount === 1 ? "warning" : "warnings"}
            </span>
          )}

          <div className="ml-auto flex shrink-0 items-center gap-3">
            {isTextFile && (
              <span className="font-mono text-[11px] tabular-nums">
                Ln {cursorPosition.line}, Col {cursorPosition.column}
              </span>
            )}
            {activeThreadContext && (
              <span className="hidden tabular-nums @[760px]:inline">
                {activeThreadContext.providerLabel} context {activeThreadContext.percent}%
              </span>
            )}
            {isTextFile && <span className="hidden @[680px]:inline">UTF-8</span>}
            {isLatex && <span className="hidden @[600px]:inline">LaTeX</span>}
            {isLatex && (
              <span className="hidden tabular-nums @[510px]:inline">
                {wordCount.toLocaleString()} words
              </span>
            )}
          </div>
        </>
      )}

      {workspaceView === "agents" && agentSummary && (
        <>
          <span className="tabular-nums">
            {agentSummary.total} {agentSummary.total === 1 ? "thread" : "threads"} ·{" "}
            {agentSummary.running} running · {agentSummary.waiting} waiting
            {agentSummary.scheduled > 0 ? ` · ${agentSummary.scheduled} scheduled` : ""}
          </span>
          {cacheSummaryLabel && (
            <div className="ml-auto flex shrink-0 items-center gap-3">
              <span className="tabular-nums">{cacheSummaryLabel}</span>
            </div>
          )}
        </>
      )}

      {workspaceView === "history" && (
        <div className="ml-auto flex shrink-0 items-center gap-3">
          {lastFetchLabel ? (
            <span className="tabular-nums">{lastFetchLabel}</span>
          ) : gitStatus?.remote ? (
            <span className="tabular-nums">
              {gitStatus.ahead > 0 || gitStatus.behind > 0
                ? `Synced · ↑${gitStatus.ahead} ↓${gitStatus.behind}`
                : "Up to date with origin"}
            </span>
          ) : null}
        </div>
      )}
    </footer>
  );
}
