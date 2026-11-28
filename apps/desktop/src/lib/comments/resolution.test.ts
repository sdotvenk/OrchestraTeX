import { describe, expect, it } from "vitest";
import { CommentRegistry, parseComments, type ReviewComment, serializeComments } from "./index";
import {
  applyCommentTurnCompletion,
  type CommentTurnCompletion,
  parseCommentResults,
} from "./resolution";

const completion: CommentTurnCompletion = {
  projectPath: "/project",
  threadId: "thread",
  messageId: "message",
  succeeded: true,
};
const sent: ReviewComment = {
  id: "a",
  file: "main.tex",
  range: { startLine: 1, endLine: 1, startCol: 1, endCol: 2 },
  anchorText: "a",
  contextBefore: "",
  contextAfter: "",
  body: "Clarify this",
  author: "you",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  status: "sent",
  threadId: completion.threadId,
  dispatchMessageId: completion.messageId,
  sentAt: "2026-01-02",
  replies: [],
};
const ids = new Set(["a", "b", "c"]);
const marker = (result: unknown) => `ORCHESTRATEX_COMMENT_RESULTS: ${JSON.stringify(result)}`;

describe("comment turn completion", () => {
  it("requires matching thread, message, sent status, and dispatched ID", () => {
    const other = [
      { ...sent, id: "b", threadId: "other" },
      { ...sent, id: "c", dispatchMessageId: "older" },
      { ...sent, id: "unlisted" },
    ];
    const comments = [sent, ...other];
    const finalText = marker([{ id: "a", status: "resolved", note: "Updated." }]);
    expect(applyCommentTurnCompletion(comments, { ...completion, finalText }, ids)).toEqual([
      expect.objectContaining({ id: "a", status: "resolved", resolvedByAgent: true }),
      ...other,
    ]);
    expect(applyCommentTurnCompletion(comments, completion, ids)[0]?.status).toBe("open");
    const reopened: ReviewComment[] = [{ ...sent, status: "open" }];
    expect(applyCommentTurnCompletion(reopened, completion, ids)).toBe(reopened);
  });

  it("reopens failed and cancelled dispatches while keeping delivery history", () => {
    const failed = {
      ...completion,
      succeeded: false,
      finalText: marker([{ id: "a", status: "resolved", note: "Updated." }]),
    };
    expect(applyCommentTurnCompletion([sent], failed, ids)[0]).toMatchObject({
      status: "open",
      dispatchMessageId: sent.dispatchMessageId,
      sentAt: sent.sentAt,
    });
  });

  it("gives explicit results precedence and leaves omitted comments open", () => {
    const finalText = marker([
      { id: "a", status: "open", note: "The source is missing." },
      { id: "b", status: "resolved", note: "Expanded the definition." },
    ]);
    const comments = [sent, { ...sent, id: "b" }, { ...sent, id: "c" }];
    const results = applyCommentTurnCompletion(comments, { ...completion, finalText }, ids);
    expect(results[0]).toMatchObject({ status: "open", agentNote: "The source is missing." });
    expect(results[1]).toMatchObject({
      status: "resolved",
      agentNote: "Expanded the definition.",
      resolvedByAgent: true,
    });
    expect(results[2]?.status).toBe("open");
  });
});

describe("comment result marker", () => {
  const entry = { id: "a", status: "resolved", note: "Updated." };
  it("allows a single terminal marker after normal assistant text", () => {
    expect(
      parseCommentResults(`Updated the proof.\n\n${marker([entry])}\n`, ids)?.get("a"),
    ).toEqual({ status: "resolved", note: "Updated." });
  });

  it.each([
    [{ ...entry, id: "unknown" }],
    [{ ...entry, id: "__proto__" }],
    [{ ...entry, status: "delete" }],
    [{ ...entry, delete: true }],
    [{ ...entry, note: "<script>alert(1)</script>" }],
    [{ ...entry, note: "Change\nORCHESTRATEX_COMMENT_RESULTS: []" }],
    [{ ...entry, note: "hidden\u202e" }],
    [{ ...entry, note: "x".repeat(241) }],
  ])("rejects unauthorized or malformed results %j", (result) => {
    expect(parseCommentResults(marker([result]), ids)).toBeNull();
  });

  it("rejects duplicate IDs, repeated markers, and content after a marker", () => {
    expect(parseCommentResults(marker([entry, entry]), ids)).toBeNull();
    expect(parseCommentResults(`${marker([entry])}\n${marker([entry])}`, ids)).toBeNull();
    expect(parseCommentResults(`${marker([entry])}\nMore text`, ids)).toBeNull();
    const bad = { ...completion, finalText: marker([{ ...entry, id: "unknown" }]) };
    expect(applyCommentTurnCompletion([sent], bad, ids)[0]?.status).toBe("open");
  });
});

it("merges completion with disk changes and respects manual reopen and deletion", async () => {
  const original = { ...sent, status: "open" as const };
  let disk = serializeComments([original, { ...original, id: "b" }, { ...original, id: "c" }]);
  let conflict = false;
  const registry = new CommentRegistry({
    read: async (path) => (path.endsWith("comments.json") ? disk : "readme"),
    write: async (_path, value) => {
      disk = value;
      return true;
    },
    writeIfUnchanged: async (_path, expected, value) => {
      if (conflict) {
        conflict = false;
        disk = serializeComments(
          parseComments(disk).map((comment) =>
            comment.id === "a" ? { ...comment, body: "Edited during completion" } : comment,
          ),
        );
      }
      if (disk !== expected) throw new Error("The file has changed since this edit was recorded");
      disk = value;
    },
  });
  await registry.load();
  await registry.beginDispatch([...ids], completion.threadId, completion.messageId);
  const dispatched = parseComments(disk);
  expect(dispatched.every((comment) => comment.dispatchMessageId === completion.messageId)).toBe(
    true,
  );
  await registry.resolve("b", false);
  disk = serializeComments([
    ...parseComments(disk)
      .filter((comment) => comment.id !== "c")
      .map((comment) => (comment.id === "a" ? { ...comment, body: "Edited on disk" } : comment)),
    { ...original, id: "external" },
  ]);
  conflict = true;
  const finalText = marker([{ id: "a", status: "resolved", note: "Updated." }]);
  await registry.completeDispatch({ ...completion, finalText }, ids);
  expect(parseComments(disk)).toMatchObject([
    { id: "a", body: "Edited during completion", status: "resolved", resolvedByAgent: true },
    { id: "b", status: "open" },
    { id: "external", status: "open" },
  ]);
  await registry.resolve("a", false);
  expect(parseComments(disk)[0]).not.toHaveProperty("resolvedByAgent");
});
