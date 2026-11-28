import {
  applyCommentTurnCompletion,
  type CommentTurnCompletion,
  commentResolutionInstructions,
  isCommentResultNote,
} from "./resolution";

export type CommentStatus = "open" | "queued" | "sent" | "resolved";

export interface CommentRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export interface CommentReply {
  id: string;
  body: string;
  author: string;
  createdAt: string;
}

export interface ReviewComment {
  id: string;
  file: string;
  range: CommentRange;
  anchorText: string;
  contextBefore: string;
  contextAfter: string;
  body: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  status: CommentStatus;
  threadId?: string;
  sentAt?: string;
  dispatchMessageId?: string;
  resolvedByAgent?: boolean;
  agentNote?: string;
  replies: CommentReply[];
}

export interface AnchoredComment {
  comment: ReviewComment;
  range: CommentRange | null;
}

function offsetAt(text: string, line: number, col: number): number {
  const lines = text.split("\n");
  let offset = 0;
  for (let i = 0; i < Math.min(line - 1, lines.length); i++) offset += (lines[i]?.length ?? 0) + 1;
  return Math.min(text.length, offset + Math.max(0, col - 1));
}

function positionAt(text: string, offset: number): { line: number; col: number } {
  const prefix = text.slice(0, offset).split("\n");
  return { line: prefix.length, col: (prefix[prefix.length - 1]?.length ?? 0) + 1 };
}

export function createAnchor(text: string, range: CommentRange) {
  const start = offsetAt(text, range.startLine, range.startCol);
  const end = offsetAt(text, range.endLine, range.endCol);
  return {
    anchorText: text.slice(start, end),
    contextBefore: text.slice(Math.max(0, start - 40), start),
    contextAfter: text.slice(end, end + 40),
  };
}

export function reanchor(comment: ReviewComment, text: string): CommentRange | null {
  const old = offsetAt(text, comment.range.startLine, comment.range.startCol);
  const oldEnd = offsetAt(text, comment.range.endLine, comment.range.endCol);
  if (comment.anchorText && text.slice(old, oldEnd) === comment.anchorText) return comment.range;
  if (!comment.anchorText) return null;
  let best = -1;
  let bestScore = -Infinity;
  let at = text.indexOf(comment.anchorText);
  while (at !== -1) {
    const before = text.slice(Math.max(0, at - comment.contextBefore.length), at);
    const after = text.slice(
      at + comment.anchorText.length,
      at + comment.anchorText.length + comment.contextAfter.length,
    );
    let match = 0;
    while (
      match < before.length &&
      match < comment.contextBefore.length &&
      before[before.length - 1 - match] ===
        comment.contextBefore[comment.contextBefore.length - 1 - match]
    )
      match++;
    let suffix = 0;
    while (
      suffix < after.length &&
      suffix < comment.contextAfter.length &&
      after[suffix] === comment.contextAfter[suffix]
    )
      suffix++;
    const score = (match + suffix) * 1000 - Math.abs(at - old);
    if (score > bestScore) {
      best = at;
      bestScore = score;
    }
    at = text.indexOf(comment.anchorText, at + 1);
  }
  if (best < 0) return null;
  const start = positionAt(text, best);
  const end = positionAt(text, best + comment.anchorText.length);
  return { startLine: start.line, startCol: start.col, endLine: end.line, endCol: end.col };
}

export function serializeComments(comments: ReviewComment[]): string {
  const sorted = [...comments].sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.range.startLine - b.range.startLine ||
      a.range.startCol - b.range.startCol ||
      a.id.localeCompare(b.id),
  );
  return `${JSON.stringify(
    {
      version: 1,
      comments: sorted.map((c) => ({
        ...c,
        range: { ...c.range },
        replies: c.replies.map((r) => ({ ...r })),
      })),
    },
    null,
    2,
  )}\n`;
}

export function parseComments(raw: string): ReviewComment[] {
  const parsed: unknown = JSON.parse(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("version" in parsed) ||
    parsed.version !== 1 ||
    !("comments" in parsed) ||
    !Array.isArray(parsed.comments)
  )
    throw new Error("Unsupported comments registry");
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const isString = (value: unknown) => typeof value === "string";
  const valid = parsed.comments.every((value: unknown) => {
    if (!isRecord(value) || !isRecord(value.range) || !Array.isArray(value.replies)) return false;
    const fields = [
      "id",
      "file",
      "anchorText",
      "contextBefore",
      "contextAfter",
      "body",
      "author",
      "createdAt",
      "updatedAt",
    ];
    const range = value.range;
    return (
      fields.every((key) => isString(value[key])) &&
      [range.startLine, range.startCol, range.endLine, range.endCol].every(
        (n) => Number.isInteger(n) && Number(n) > 0,
      ) &&
      ["open", "queued", "sent", "resolved"].includes(String(value.status)) &&
      (value.threadId === undefined || isString(value.threadId)) &&
      (value.sentAt === undefined || isString(value.sentAt)) &&
      (value.dispatchMessageId === undefined || isString(value.dispatchMessageId)) &&
      (value.resolvedByAgent === undefined || typeof value.resolvedByAgent === "boolean") &&
      (value.agentNote === undefined || isCommentResultNote(value.agentNote)) &&
      value.replies.every(
        (reply: unknown) =>
          isRecord(reply) && [reply.id, reply.body, reply.author, reply.createdAt].every(isString),
      )
    );
  });
  if (!valid) throw new Error("Invalid comments registry");
  return parsed.comments as ReviewComment[];
}

export const COMMENTS_FILE_PATH = ".orchestratex/comments.json";

export type CommentStorage = {
  read: (path: string) => Promise<string | null>;
  write: (path: string, value: string) => Promise<boolean>;
  writeIfUnchanged?: (path: string, expected: string, value: string) => Promise<void>;
  createDirectory: (path: string) => Promise<void>;
};

/** One registry instance per project. Mutations are serialized to preserve concurrent callers. */
export class CommentRegistry {
  private comments: ReviewComment[] = [];
  private listeners = new Set<() => void>();
  private queue: Promise<void> = Promise.resolve();
  private ready: Promise<void> | null = null;
  private lastSyncedRaw: string | null | undefined = undefined;
  constructor(private storage: CommentStorage) {}
  list(): ReviewComment[] {
    return [...this.comments];
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  load(): Promise<void> {
    const operation = this.queue.then(() => this.loadFromDisk());
    this.ready = operation;
    this.queue = operation.catch(() => {});
    return operation;
  }
  reload(): Promise<void> {
    return this.load();
  }
  private async readDiskState(): Promise<{ comments: ReviewComment[]; raw: string | null }> {
    try {
      const raw = await this.storage.read(COMMENTS_FILE_PATH);
      return { comments: raw === null ? [] : parseComments(raw), raw };
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith("FILE_NOT_FOUND:"))) throw error;
      return { comments: [], raw: null };
    }
  }
  private async loadFromDisk(): Promise<void> {
    try {
      const { comments, raw } = await this.readDiskState();
      if (this.lastSyncedRaw !== undefined && raw === this.lastSyncedRaw) {
        return;
      }
      this.comments = comments;
      this.lastSyncedRaw = raw;
      this.emit();
    } catch (error) {
      this.lastSyncedRaw = undefined;
      throw error;
    }
  }
  private emit() {
    for (const listener of this.listeners) listener();
  }
  private mutate(update: (comments: ReviewComment[]) => ReviewComment[]): Promise<void> {
    const ready = this.ready;
    const operation = this.queue.then(async () => {
      if (!ready) throw new Error("Comments have not been loaded");
      await ready;
      const { comments: disk, raw } = await this.readDiskState();
      const next = update(disk);
      if (next === disk) return;
      await this.storage.createDirectory(".orchestratex");
      try {
        await this.storage.read(".orchestratex/README.md");
      } catch (error) {
        if (!(error instanceof Error && error.message.startsWith("FILE_NOT_FOUND:"))) throw error;
        if (
          !(await this.storage.write(
            ".orchestratex/README.md",
            "# OrchestraTeX project data\n\nThis folder contains project metadata such as review comments. LaTeX compilers and other editors ignore it unless explicitly asked to read it. It can be committed to version control.\n",
          ))
        )
          throw new Error("Could not write project data README");
      }
      let expected = raw;
      let updated = next;
      for (let attempt = 0; ; attempt++) {
        const serialized = serializeComments(updated);
        try {
          if (expected !== null && this.storage.writeIfUnchanged) {
            await this.storage.writeIfUnchanged(COMMENTS_FILE_PATH, expected, serialized);
          } else if (!(await this.storage.write(COMMENTS_FILE_PATH, serialized))) {
            throw new Error("Could not save comments");
          }
        } catch (error) {
          if (attempt >= 2 || !String(error).includes("The file has changed since this edit")) {
            throw error;
          }
          const latest = await this.readDiskState();
          expected = latest.raw;
          updated = update(latest.comments);
          if (updated === latest.comments) return;
          continue;
        }
        this.lastSyncedRaw = serialized;
        this.comments = updated;
        this.emit();
        return;
      }
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
  add(
    input: Omit<ReviewComment, "id" | "createdAt" | "updatedAt" | "status" | "replies">,
  ): Promise<void> {
    const now = new Date().toISOString();
    return this.mutate((comments) => [
      ...comments,
      {
        ...input,
        id: crypto.randomUUID(),
        createdAt: now,
        updatedAt: now,
        status: "open",
        replies: [],
      },
    ]);
  }
  resolve(id: string, resolved = true): Promise<void> {
    return this.mutate((comments) =>
      comments.map((c) =>
        c.id === id
          ? {
              ...c,
              status: resolved ? "resolved" : "open",
              updatedAt: new Date().toISOString(),
              resolvedByAgent: undefined,
              agentNote: undefined,
            }
          : c,
      ),
    );
  }
  setStatus(ids: string[], status: CommentStatus, threadId?: string): Promise<void> {
    return this.mutate((comments) => transitionComments(comments, ids, status, threadId));
  }
  beginDispatch(ids: string[], threadId: string, messageId: string): Promise<void> {
    return this.mutate((comments) => {
      const selected = new Set(ids);
      if (
        comments.filter((comment) => selected.has(comment.id) && canDispatch(comment)).length !==
        selected.size
      ) {
        throw new Error("Selected comments changed before dispatch");
      }
      return transitionComments(comments, ids, "sent", threadId).map((comment) =>
        selected.has(comment.id)
          ? { ...comment, dispatchMessageId: messageId, agentNote: undefined }
          : comment,
      );
    });
  }
  completeDispatch(completion: CommentTurnCompletion, ids: ReadonlySet<string>): Promise<void> {
    return this.mutate((comments) => applyCommentTurnCompletion(comments, completion, ids));
  }
  reply(id: string, body: string, author = "you"): Promise<void> {
    return this.mutate((comments) =>
      comments.map((c) =>
        c.id === id
          ? {
              ...c,
              updatedAt: new Date().toISOString(),
              replies: [
                ...c.replies,
                { id: crypto.randomUUID(), body, author, createdAt: new Date().toISOString() },
              ],
            }
          : c,
      ),
    );
  }
  delete(id: string): Promise<void> {
    return this.mutate((comments) => comments.filter((c) => c.id !== id));
  }
}

export function transitionComments(
  comments: ReviewComment[],
  ids: string[],
  status: CommentStatus,
  threadId?: string,
): ReviewComment[] {
  const selected = new Set(ids);
  const now = new Date().toISOString();
  return comments.map((comment) =>
    selected.has(comment.id)
      ? {
          ...comment,
          status,
          updatedAt: now,
          ...(status === "sent" ? { sentAt: now } : {}),
          ...(threadId ? { threadId } : {}),
        }
      : comment,
  );
}

export function buildCommentPrompt(items: { comment: ReviewComment; text: string }[]): string {
  return `Please address the following review comments.\n\n${commentResolutionInstructions()}\n\n${items
    .map(({ comment, text }, index) => {
      const range = reanchor(comment, text) ?? comment.range;
      const lines = text.split("\n");
      const start = Math.max(1, range.startLine - 2);
      const end = Math.min(lines.length, start + 40, range.endLine + 2);
      const excerpt = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line.length > 400 ? `${line.slice(0, 400)}…` : line}`)
        .join("\n");
      return `${index + 1}. ${comment.file}:${range.startLine}\nComment ID: ${JSON.stringify(comment.id)}\n${comment.body}\nSource context:\n${excerpt}`;
    })
    .join("\n\n")}`;
}

function canDispatch(comment: ReviewComment): boolean {
  return comment.status !== "resolved" && !(comment.status === "sent" && comment.dispatchMessageId);
}

export function reconcileDispatchComments(
  requested: ReviewComment[],
  latest: ReviewComment[],
): ReviewComment[] {
  const byId = new Map(latest.map((comment) => [comment.id, comment]));
  return requested.flatMap((item) => {
    const current = byId.get(item.id);
    return current && canDispatch(current) ? [current] : [];
  });
}

export async function loadCommentSources(
  comments: ReviewComment[],
  readFile: (file: string) => Promise<string | null>,
): Promise<{ sources: { comment: ReviewComment; text: string }[]; missing: string[] }> {
  const files = [...new Set(comments.map((comment) => comment.file))];
  const entries = await Promise.all(
    files.map(async (file) => {
      try {
        return [file, await readFile(file)] as const;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("FILE_NOT_FOUND:"))
          return [file, null] as const;
        throw error;
      }
    }),
  );
  const texts = new Map(entries);
  return {
    sources: comments.flatMap((comment) => {
      const text = texts.get(comment.file);
      return text == null ? [] : [{ comment, text }];
    }),
    missing: entries.filter(([, text]) => text === null).map(([file]) => file),
  };
}
