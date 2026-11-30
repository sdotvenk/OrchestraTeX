"use client";

import type { FileNode } from "@orchestratex/shared";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { projectRelativePath } from "@/lib/agent/edit-attribution";
import { type CommentRegistry, isCommentSource, type ReviewComment } from "@/lib/comments";
import {
  type BuildMatch,
  type BuildSummary,
  matchingBuilds,
  preparePdfComments,
  type ReviewMapping,
  reviewPoints,
} from "@/lib/comments/pdf-review-import";
import type { PdfReview } from "@/lib/comments/pdf-review-reader";
import { readReviewFile } from "@/lib/project-data/trust";

type Prepared = { comments: ReviewComment[]; skipped: number };
type Result = Awaited<ReturnType<CommentRegistry["importPdf"]>>;
type Stage =
  | { type: "reading" }
  | { type: "review"; pdf: PdfReview; matches: BuildMatch[] }
  | { type: "confirm"; prepared: Prepared }
  | { type: "saving"; prepared: Prepared }
  | { type: "done"; result: Result }
  | { type: "error"; message: string; prepared?: Prepared };

function sourcePaths(files: FileNode[], projectPath: string, paths = new Set<string>()) {
  for (const file of files) {
    if (paths.size > 128) break;
    if (file.type === "directory") {
      if (file.children) sourcePaths(file.children, projectPath, paths);
    } else {
      const path = projectRelativePath(projectPath, file.path);
      if (path && isCommentSource(path)) paths.add(path);
    }
  }
  return paths;
}

function describeError(error: unknown) {
  const message = String(error).replace(/^Error: /, "");
  return /^Choose |^Could not |^This PDF |^The PDF |^Comments /.test(message)
    ? message
    : "Could not import this PDF review.";
}

export function PdfReviewImportDialog({
  projectPath,
  files,
  registry,
  onClose,
}: {
  projectPath: string;
  files: FileNode[];
  registry: CommentRegistry;
  onClose: () => void;
}) {
  const [stage, setStage] = useState<Stage>({ type: "reading" });
  const [selectedBuild, setSelectedBuild] = useState("");
  const controller = useRef<AbortController | null>(null);
  const started = useRef<Promise<ArrayBuffer> | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    started.current ??= invoke<ArrayBuffer>("pdf_review_pick");
    const selection = started.current;
    void (async () => {
      try {
        const bytes = await selection;
        abort.signal.throwIfAborted();
        if (!bytes.byteLength) {
          closeRef.current();
          return;
        }
        const { readPdfReview } = await import("@/lib/comments/pdf-review");
        const pdf = await readPdfReview(bytes, true, abort.signal);
        if (!pdf.notes.length) {
          setStage({ type: "done", result: { matched: 0, unplaced: 0, skipped: pdf.skipped } });
          return;
        }
        const builds = await invoke<BuildSummary[]>("pdf_review_builds", { projectPath });
        const candidates: BuildMatch[] = [];
        for (const build of builds) {
          abort.signal.throwIfAborted();
          try {
            const archived = await invoke<ArrayBuffer>("pdf_review_build_pdf", {
              projectPath,
              id: build.id,
            });
            const signature = await readPdfReview(archived, false, abort.signal);
            candidates.push({ ...build, ...signature });
          } catch {
            // A pruned or unreadable build cannot provide reliable coordinates.
          }
        }
        abort.signal.throwIfAborted();
        const matches = matchingBuilds(pdf, candidates);
        setSelectedBuild(matches.length === 1 ? (matches[0]?.id ?? "") : "");
        setStage({ type: "review", pdf, matches });
      } catch (error) {
        if (!abort.signal.aborted) setStage({ type: "error", message: describeError(error) });
      }
    })();
    return () => abort.abort();
  }, [projectPath]);

  const prepare = async (pdf: PdfReview, candidate?: BuildMatch) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    setStage({ type: "reading" });
    try {
      const points = candidate ? reviewPoints(pdf.notes) : [];
      const mapping = candidate
        ? await invoke<ReviewMapping>("pdf_review_map", { projectPath, id: candidate.id, points })
        : undefined;
      const paths = mapping
        ? Object.keys(mapping.sources).filter(isCommentSource)
        : [...sourcePaths(files, projectPath)];
      const sources = new Map<string, string>();
      let remaining = 2 * 1024 * 1024;
      let complete = paths.length <= 128;
      for (const file of paths.slice(0, 128)) {
        signal.throwIfAborted();
        const text = await readReviewFile(projectPath, file).catch(() => null);
        if (text === null || text.length > Math.min(remaining, 256 * 1024)) {
          complete = false;
          continue;
        }
        sources.set(file, text);
        remaining -= text.length;
      }
      // A partial scan cannot rule out a second occurrence in an unchecked file.
      if (!mapping && !complete) sources.clear();
      const prepared = await preparePdfComments(
        pdf,
        sources,
        candidate?.main ?? paths[0] ?? "",
        mapping,
      );
      signal.throwIfAborted();
      setStage({ type: "confirm", prepared });
    } catch (error) {
      if (!signal.aborted) setStage({ type: "error", message: describeError(error) });
    }
  };

  const save = async (prepared: Prepared) => {
    setStage({ type: "saving", prepared });
    try {
      const result = await registry.importPdf(prepared.comments);
      setStage({ type: "done", result: { ...result, skipped: result.skipped + prepared.skipped } });
    } catch (error) {
      setStage({ type: "error", message: describeError(error), prepared });
    }
  };

  const chosen =
    stage.type === "review" ? stage.matches.find((build) => build.id === selectedBuild) : undefined;
  const prepared = stage.type === "confirm" || stage.type === "saving" ? stage.prepared : undefined;
  const result =
    stage.type === "done"
      ? stage.result
      : prepared && {
          matched: prepared.comments.filter(({ importedPdf }) => !importedPdf?.needsPlacement)
            .length,
          unplaced: prepared.comments.filter(({ importedPdf }) => importedPdf?.needsPlacement)
            .length,
          skipped: prepared.skipped,
        };

  return (
    <Modal title="Import PDF review" onClose={onClose} className="max-w-md">
      <div className="space-y-3 px-5 py-4 text-sm text-muted" aria-live="polite">
        {stage.type === "reading" && <p>Reading the PDF review…</p>}
        {stage.type === "error" && <p role="alert">{stage.message}</p>}
        {stage.type === "review" && (
          <>
            {stage.matches.length === 0 && <p>This PDF doesn’t match a saved build.</p>}
            {stage.matches.length === 1 && chosen && (
              <p className="break-words">
                Matched the {new Date(chosen.createdAt).toLocaleString()} build of{" "}
                <span className="font-mono">{chosen.main}</span>.
              </p>
            )}
            {stage.matches.length > 1 && (
              <label className="grid gap-2">
                Several builds match. Choose the one your reviewer used.
                <select
                  className="min-w-0 rounded-md border border-border bg-panel px-2 py-1 text-foreground"
                  value={selectedBuild}
                  onChange={(event) => setSelectedBuild(event.target.value)}
                >
                  <option value="">Choose a build</option>
                  {stage.matches.map((build) => (
                    <option key={build.id} value={build.id}>
                      {build.main} · {new Date(build.createdAt).toLocaleString()}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </>
        )}
        {result && (
          <p className="flex flex-wrap gap-x-3 gap-y-1 tabular-nums">
            <span className="whitespace-nowrap">{result.matched} matched</span>
            <span className="whitespace-nowrap">{result.unplaced} need placing</span>
            <span className="whitespace-nowrap">{result.skipped} skipped</span>
          </p>
        )}
        {result && result.unplaced > 0 && <p>Place the remaining notes from the Comments panel.</p>}
        {prepared && prepared.comments.length > 0 && stage.type === "confirm" && (
          <ul className="max-h-40 overflow-auto divide-y divide-border border-y border-border">
            {prepared.comments.map((comment) => (
              <li key={comment.id} className="grid min-w-0 gap-0.5 py-2">
                <span className="truncate text-foreground">
                  {comment.author} · Page {comment.importedPdf?.page}
                </span>
                <span className="truncate">{comment.body}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-4">
        <button
          type="button"
          className="btn btn-sm btn-secondary whitespace-nowrap"
          onClick={onClose}
        >
          {stage.type === "done" || stage.type === "error" || stage.type === "saving"
            ? "Close"
            : "Cancel"}
        </button>
        {stage.type === "review" && (
          <>
            {stage.matches.length !== 1 && (
              <button
                type="button"
                className="btn btn-sm btn-secondary whitespace-nowrap"
                onClick={() => void prepare(stage.pdf)}
              >
                Match highlighted text
              </button>
            )}
            {stage.matches.length > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-primary whitespace-nowrap"
                disabled={!chosen}
                onClick={() => void prepare(stage.pdf, chosen)}
              >
                Review notes
              </button>
            )}
          </>
        )}
        {stage.type === "confirm" && prepared && (
          <button
            type="button"
            className="btn btn-sm btn-primary whitespace-nowrap"
            onClick={() => void save(prepared)}
          >
            Import notes
          </button>
        )}
        {stage.type === "error" && stage.prepared && (
          <button
            type="button"
            className="btn btn-sm btn-primary whitespace-nowrap"
            onClick={() => stage.prepared && void save(stage.prepared)}
          >
            Try again
          </button>
        )}
      </footer>
    </Modal>
  );
}
