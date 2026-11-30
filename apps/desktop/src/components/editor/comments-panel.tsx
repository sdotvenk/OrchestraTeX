"use client";

import { useEffect, useState } from "react";
import { formatRelativeTime } from "@/components/agent/utils";
import {
  type CommentRegistry,
  isLegacySentComment,
  type ReviewComment,
  reanchor,
} from "@/lib/comments";

import { readTrackedCommentIds } from "@/lib/comments/use-comment-turn-resolution";

export function formatSentTime(sentAt: string): { label: string; title: string } {
  const timestamp = Date.parse(sentAt);
  if (Number.isNaN(timestamp)) return { label: sentAt, title: sentAt };
  return {
    label: formatRelativeTime(timestamp),
    title: new Date(timestamp).toLocaleString(),
  };
}

type Props = {
  registry: CommentRegistry;
  comments: ReviewComment[];
  projectPath: string;
  activeFile?: string;
  activeText: string;
  readFile: (path: string) => Promise<string | null>;
  onJump: (file: string, line: number) => void;
  onAddress?: (comments: ReviewComment[]) => void;
  dispatchDisabled?: boolean;
  focusedComment?: { id: string; request: number } | null;
  onClose: () => void;
  onImportPdf: () => void;
  onPlacePdf: (id: string) => void;
  onError: (error: unknown) => void;
};

export function CommentsPanel({
  registry,
  comments,
  projectPath,
  focusedComment,
  activeFile,
  activeText,
  readFile,
  onJump,
  onClose,
  onImportPdf,
  onPlacePdf,
  onError,
  onAddress,
  dispatchDisabled,
}: Props) {
  const [status, setStatus] = useState<"open" | "queued" | "sent" | "resolved" | "all">("open");
  const [scope, setScope] = useState<"all" | "file">("all");
  const [replyId, setReplyId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState("");
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [texts, setTexts] = useState<Record<string, string | null>>({});
  useEffect(() => {
    let cancelled = false;
    const files = [...new Set(comments.map((c) => c.file))].filter((file) => file !== activeFile);
    void Promise.all(
      files.map(async (file) => {
        try {
          return [file, await readFile(file)] as const;
        } catch {
          return [file, null] as const;
        }
      }),
    ).then((entries) => {
      if (!cancelled) setTexts(Object.fromEntries(entries));
    });
    return () => {
      cancelled = true;
    };
  }, [comments, activeFile, readFile]);
  useEffect(() => {
    if (!focusedComment) return;
    setStatus("all");
    setScope("all");
    requestAnimationFrame(() => document.getElementById(`comment-${focusedComment.id}`)?.focus());
  }, [focusedComment]);
  const filtered = comments.filter(
    (c) => (status === "all" || c.status === status) && (scope === "all" || c.file === activeFile),
  );
  const rows = filtered.map((comment) => ({
    comment,
    range: reanchor(
      comment,
      comment.file === activeFile ? activeText : (texts[comment.file] ?? ""),
    ),
  }));
  const renderRow = ({ comment, range }: (typeof rows)[number]) => {
    const sent = comment.sentAt ? formatSentTime(comment.sentAt) : null;
    const inFlight = comment.status === "sent" && Boolean(comment.dispatchMessageId);
    return (
      <article
        id={`comment-${comment.id}`}
        tabIndex={-1}
        key={comment.id}
        className="border-t border-border py-3 space-y-2"
      >
        {comment.importedPdf?.needsPlacement ? (
          <p className="text-xs text-muted">
            PDF page {comment.importedPdf.page} · Needs placement
          </p>
        ) : (
          <button
            type="button"
            className="text-left text-xs text-accent hover:underline"
            onClick={() => onJump(comment.file, range?.startLine ?? comment.range.startLine)}
          >
            {comment.file}:{range?.startLine ?? comment.range.startLine}
          </button>
        )}
        {comment.importedPdf?.needsPlacement &&
          comment.importedPdf.quote &&
          comment.importedPdf.quote !== comment.body && (
            <p className="border-l border-border pl-2 text-xs text-muted">
              {comment.importedPdf.quote}
            </p>
          )}
        <p className="text-sm whitespace-pre-wrap">{comment.body}</p>
        <p className="text-xs text-muted">
          {comment.author} · {comment.status}
          {comment.importedPdf && " · Imported"}
          {sent && (
            <>
              {" · sent "}
              <time dateTime={comment.sentAt} title={sent.title}>
                {sent.label}
              </time>
            </>
          )}
        </p>
        {comment.status === "resolved" && comment.resolvedByAgent && (
          <span className="inline-block rounded-full bg-accent-soft px-2 py-0.5 text-xs text-accent">
            Resolved by agent
          </span>
        )}
        {comment.agentNote && (
          <p className="text-xs text-muted break-words">Agent note: {comment.agentNote}</p>
        )}
        {comment.replies.map((reply) => (
          <p key={reply.id} className="text-xs whitespace-pre-wrap pl-3 border-l border-border">
            {reply.author}: {reply.body}
          </p>
        ))}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs whitespace-nowrap [&>button]:h-6">
          {comment.importedPdf?.needsPlacement && comment.status === "open" && (
            <button
              type="button"
              className="hover:underline"
              onClick={() => onPlacePdf(comment.id)}
            >
              Place in source
            </button>
          )}
          {onAddress &&
            !comment.importedPdf?.needsPlacement &&
            comment.status !== "resolved" &&
            !inFlight && (
              <>
                <button
                  type="button"
                  className="hover:underline"
                  disabled={dispatchDisabled}
                  onClick={() => onAddress([comment])}
                >
                  Address now
                </button>
                {comment.status !== "queued" && (
                  <button
                    type="button"
                    className="hover:underline"
                    onClick={() => void registry.setStatus([comment.id], "queued").catch(onError)}
                  >
                    Queue
                  </button>
                )}
              </>
            )}
          {comment.status === "sent" && !inFlight && (
            <button
              type="button"
              className="hover:underline"
              onClick={() => void registry.resolve(comment.id, false).catch(onError)}
            >
              Reopen
            </button>
          )}
          <button
            type="button"
            className="hover:underline"
            onClick={() =>
              void registry
                .resolve(comment.id, !inFlight && comment.status !== "resolved")
                .catch(onError)
            }
          >
            {inFlight || comment.status === "resolved" ? "Reopen" : "Resolve"}
          </button>
          <button
            type="button"
            className="hover:underline"
            onClick={() => {
              setReplyId(comment.id);
              setReplyBody("");
            }}
          >
            Reply
          </button>
          <button
            type="button"
            className="hover:underline"
            onClick={() => {
              if (deleteId === comment.id) {
                void registry.delete(comment.id).catch(onError);
                setDeleteId(null);
              } else setDeleteId(comment.id);
            }}
          >
            {deleteId === comment.id ? "Confirm delete" : "Delete"}
          </button>
        </div>
        {replyId === comment.id && (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!replyBody.trim()) return;
              void registry
                .reply(comment.id, replyBody.trim())
                .then(() => setReplyId(null))
                .catch(onError);
            }}
            className="space-y-1"
          >
            <textarea
              aria-label="Reply"
              className="w-full rounded border border-border bg-background p-1 text-xs"
              value={replyBody}
              onChange={(event) => setReplyBody(event.target.value)}
            />
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs whitespace-nowrap [&>button]:h-6">
              <button type="submit">Send reply</button>
              <button type="button" onClick={() => setReplyId(null)}>
                Cancel
              </button>
            </div>
          </form>
        )}
      </article>
    );
  };
  let legacyCount = 0;
  try {
    const trackedIds = readTrackedCommentIds(projectPath);
    legacyCount = comments.filter((comment) => isLegacySentComment(comment, trackedIds)).length;
  } catch {
    // Keep recovery unavailable when dispatch storage cannot be read.
  }
  const queued = comments.filter((comment) => comment.status === "queued");

  return (
    <aside
      className="absolute z-30 right-0 top-8 bottom-0 w-72 max-w-full border-l border-border bg-panel p-3 overflow-auto shadow-lg"
      aria-label="Comments review"
    >
      <div className="flex justify-between items-center">
        <h2 className="font-medium text-sm">Comments</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close comments"
          className="size-7 shrink-0 inline-flex items-center justify-center rounded-md hover:bg-subtle"
        >
          ×
        </button>
      </div>
      <button
        type="button"
        className="btn btn-secondary btn-sm mt-2 whitespace-nowrap"
        onClick={onImportPdf}
      >
        Import PDF review
      </button>
      {legacyCount > 0 && (
        <div className="mt-3 space-y-1 text-xs text-muted">
          <p>Older sent comments can be returned to Open for review.</p>
          <button
            type="button"
            className="hover:underline text-accent"
            onClick={() =>
              void registry
                .reopenLegacySent(() => readTrackedCommentIds(projectPath))
                .then(() => {
                  setStatus("open");
                  setScope("all");
                })
                .catch(onError)
            }
          >
            Reopen older sent comments ({legacyCount})
          </button>
        </div>
      )}
      <div className="flex items-center gap-2 my-3 text-xs [&>select]:min-w-0 [&>select]:h-7 [&>select]:truncate">
        <select
          aria-label="Comment status"
          value={status}
          onChange={(e) => setStatus(e.target.value as typeof status)}
        >
          <option value="open">Open</option>
          <option value="queued">Queued</option>
          <option value="sent">Sent</option>
          <option value="resolved">Resolved</option>
          <option value="all">All statuses</option>
        </select>
        <select
          aria-label="Comment scope"
          value={scope}
          onChange={(e) => setScope(e.target.value as typeof scope)}
        >
          <option value="all">All files</option>
          <option value="file">This file</option>
        </select>
      </div>
      {onAddress && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn btn-secondary btn-sm whitespace-nowrap"
            disabled={dispatchDisabled || queued.length === 0}
            onClick={() => onAddress(queued)}
          >
            Run batch ({queued.length})
          </button>
          {dispatchDisabled && queued.length > 0 && (
            <span className="text-xs text-muted">Select an idle thread to run this batch.</span>
          )}
        </div>
      )}
      {rows.filter((row) => row.range).map(renderRow)}
      {rows.filter(({ comment }) => comment.importedPdf?.needsPlacement).map(renderRow)}
      {rows.some(({ comment, range }) => !range && !comment.importedPdf?.needsPlacement) && (
        <>
          <h3 className="text-xs font-medium mt-4">Detached</h3>
          {rows
            .filter(({ comment, range }) => !range && !comment.importedPdf?.needsPlacement)
            .map(renderRow)}
        </>
      )}
      {rows.length === 0 && (
        <p className="py-2 text-xs text-muted">
          {comments.length === 0
            ? "Select text or a spot in the PDF to add a comment."
            : status === "all"
              ? "No comments in this file."
              : `No ${status} comments.`}
        </p>
      )}
    </aside>
  );
}
