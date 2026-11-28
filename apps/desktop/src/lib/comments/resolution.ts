import type { ReviewComment } from "./index";

const RESULTS_PREFIX = "ORCHESTRATEX_COMMENT_RESULTS: ";
const MAX_NOTE_LENGTH = 240;

export interface CommentTurnCompletion {
  projectPath: string;
  threadId: string;
  messageId: string;
  succeeded: boolean;
  finalText?: string | null;
}

interface CommentResult {
  status: "resolved" | "open";
  note: string;
}

export function commentResolutionInstructions(): string {
  return [
    "Use the comment IDs below to report what you addressed.",
    "End your final reply with one plain-text line in this format:",
    `${RESULTS_PREFIX}[{"id":"COMMENT_ID","status":"resolved","note":"Short description of the change"}]`,
    `Use only the listed IDs, with each ID appearing at most once. Use status "open" for anything you could not address and explain why. Notes must be plain text on one line, up to ${MAX_NOTE_LENGTH} characters. Omitted comments are resolved automatically when the turn succeeds. Leave .orchestratex/comments.json to the app.`,
  ].join("\n");
}

export function isCommentResultNote(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_NOTE_LENGTH &&
    value.trim() === value &&
    // Keep notes single-line plain text, without markup or invisible control characters.
    !/[<>`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  );
}

/** An absent marker uses the completion default. A malformed marker leaves the batch open. */
export function parseCommentResults(
  finalText: string,
  ids: ReadonlySet<string>,
): Map<string, CommentResult> | null {
  const text = finalText.trimEnd();
  const markers = text.split(/\r?\n/).filter((line) => line.startsWith(RESULTS_PREFIX.trimEnd()));
  if (markers.length === 0) return new Map();
  const line = markers[0];
  if (
    markers.length !== 1 ||
    !line?.startsWith(RESULTS_PREFIX) ||
    !text.endsWith(line) ||
    line.length > RESULTS_PREFIX.length + ids.size * 1800 + 2
  ) {
    return null;
  }
  let entries: unknown;
  try {
    entries = JSON.parse(line.slice(RESULTS_PREFIX.length));
  } catch {
    return null;
  }
  if (!Array.isArray(entries) || entries.length > ids.size) return null;
  const results = new Map<string, CommentResult>();
  for (const entry of entries as unknown[]) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Object.keys(entry).length !== 3 ||
      !("id" in entry) ||
      typeof entry.id !== "string" ||
      !ids.has(entry.id) ||
      results.has(entry.id) ||
      !("status" in entry) ||
      (entry.status !== "open" && entry.status !== "resolved") ||
      !("note" in entry) ||
      !isCommentResultNote(entry.note)
    ) {
      return null;
    }
    results.set(entry.id, { status: entry.status, note: entry.note });
  }
  return results;
}

export function applyCommentTurnCompletion(
  comments: ReviewComment[],
  completion: CommentTurnCompletion,
  dispatchedIds: ReadonlySet<string>,
): ReviewComment[] {
  const matches = (comment: ReviewComment) =>
    dispatchedIds.has(comment.id) &&
    comment.status === "sent" &&
    comment.threadId === completion.threadId &&
    comment.dispatchMessageId === completion.messageId;
  if (!comments.some(matches)) return comments;

  const results = completion.succeeded
    ? parseCommentResults(completion.finalText ?? "", dispatchedIds)
    : null;
  const updatedAt = new Date().toISOString();
  return comments.map((comment) => {
    if (!matches(comment)) return comment;
    const result = results?.get(comment.id);
    const status = results ? (result?.status ?? "resolved") : "open";
    return {
      ...comment,
      status,
      updatedAt,
      resolvedByAgent: status === "resolved" ? true : undefined,
      agentNote: result?.note,
    };
  });
}
