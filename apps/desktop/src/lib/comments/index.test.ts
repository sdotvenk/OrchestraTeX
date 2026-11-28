import { describe, expect, it } from "vitest";
import {
  createAnchor,
  parseComments,
  type ReviewComment,
  reanchor,
  serializeComments,
} from "./index";

const text = "First line\nSelected text here\nLast line";
const range = { startLine: 2, startCol: 1, endLine: 2, endCol: 14 };
const comment: ReviewComment = {
  id: "b",
  file: "b.tex",
  range,
  ...createAnchor(text, range),
  body: "Check",
  author: "you",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  status: "open",
  replies: [],
};

describe("comment registry format", () => {
  it("serializes versioned comments in deterministic file and line order", () => {
    const raw = serializeComments([
      comment,
      { ...comment, id: "a", file: "a.tex" },
      { ...comment, id: "c", range: { ...range, startLine: 1 } },
    ]);
    expect(JSON.parse(raw).version).toBe(1);
    expect(parseComments(raw).map((c) => c.id)).toEqual(["a", "c", "b"]);
    expect(raw.endsWith("\n")).toBe(true);
    expect(() => parseComments('{"version":2,"comments":[]}')).toThrow();
  });
  it("preserves unknown fields on comments, ranges, and replies", () => {
    const withExtra = {
      ...comment,
      extraComment: "keep-me",
      range: { ...range, extraRange: 42 },
      replies: [
        {
          id: "r1",
          body: "reply",
          author: "agent",
          createdAt: "2026-01-02",
          extraReply: true,
        },
      ],
    } as unknown as ReviewComment;
    const roundTripped = parseComments(serializeComments([withExtra]))[0] as unknown as Record<
      string,
      unknown
    >;
    expect(roundTripped.extraComment).toBe("keep-me");
    expect((roundTripped.range as Record<string, unknown>).extraRange).toBe(42);
    expect((roundTripped.replies as Record<string, unknown>[])[0]?.extraReply).toBe(true);
  });
  it("keeps exact anchors and relocates moved selections using context", () => {
    expect(reanchor(comment, text)).toEqual(range);
    expect(reanchor(comment, `new\n${text}`)).toEqual({ ...range, startLine: 3, endLine: 3 });
    expect(
      reanchor(comment, "Selected text elsewhere\nFirst line\nSelected text here\nLast line"),
    ).toEqual({ ...range, startLine: 3, endLine: 3 });
    expect(reanchor(comment, "selection removed")).toBeNull();
  });
});

it("re-reads disk for each queued mutation and refuses corrupt data", async () => {
  const { CommentRegistry } = await import("./index");
  let disk = serializeComments([comment]);
  const registry = new CommentRegistry({
    read: async (path) => (path.endsWith("comments.json") ? disk : "readme"),
    write: async (path, value) => {
      if (path.endsWith("comments.json")) disk = value;
      return true;
    },
  });
  await registry.load();
  disk = serializeComments([
    { ...comment, body: "external edit" },
    { ...comment, id: "external" },
  ]);
  await registry.setStatus([comment.id], "sent", "thread");
  await registry.resolve(comment.id, false);
  const saved = parseComments(disk);
  expect(saved).toHaveLength(2);
  expect(saved.find((c) => c.id === comment.id)).toMatchObject({
    body: "external edit",
    status: "open",
    threadId: "thread",
    sentAt: expect.any(String),
  });
  disk = "broken";
  await expect(registry.delete(comment.id)).rejects.toThrow();
  expect(disk).toBe("broken");
});

it("completes a mutation queued immediately before a reload", async () => {
  const { CommentRegistry } = await import("./index");
  let disk = serializeComments([comment]);
  const registry = new CommentRegistry({
    read: async (path) => (path.endsWith("comments.json") ? disk : "readme"),
    write: async (path, value) => {
      if (path.endsWith("comments.json")) disk = value;
      return true;
    },
  });
  await registry.load();
  disk = serializeComments([{ ...comment, body: "external edit" }]);
  const mutation = registry.resolve(comment.id, true);
  const reload = registry.reload();
  await Promise.all([mutation, reload]);
  expect(registry.list()[0]).toMatchObject({ body: "external edit", status: "resolved" });
  expect(parseComments(disk)[0]).toMatchObject({ body: "external edit", status: "resolved" });
});

it("reloads external edits, skips own writes, handles deletion, and fails closed on corrupt reloads", async () => {
  const { CommentRegistry } = await import("./index");
  let disk: string | null = serializeComments([comment]);
  const registry = new CommentRegistry({
    read: async (path) => {
      if (!path.endsWith("comments.json")) return "readme";
      if (disk === null) throw new Error(`FILE_NOT_FOUND:${path}`);
      return disk;
    },
    write: async (path, value) => {
      if (path.endsWith("comments.json")) disk = value;
      return true;
    },
  });
  let notifications = 0;
  registry.subscribe(() => {
    notifications++;
  });

  await registry.load();
  expect(notifications).toBe(1);

  // Reload with unchanged disk contents (such as the app's own write event) does not emit.
  await registry.resolve(comment.id, true);
  expect(notifications).toBe(2);
  await registry.reload();
  expect(notifications).toBe(2);

  // External modification is picked up on reload.
  disk = serializeComments([{ ...comment, body: "updated externally" }]);
  await registry.reload();
  expect(notifications).toBe(3);
  expect(registry.list()[0]?.body).toBe("updated externally");

  // Corrupt file fails closed on reload and blocks mutations until fixed.
  disk = "{not valid json";
  await expect(registry.reload()).rejects.toThrow();
  expect(disk).toBe("{not valid json");
  await expect(registry.delete(comment.id)).rejects.toThrow();
  expect(disk).toBe("{not valid json");

  // Valid file restored on disk recovers on reload.
  disk = serializeComments([{ ...comment, body: "recovered" }]);
  await registry.reload();
  expect(registry.list()[0]?.body).toBe("recovered");

  // Deleting comments.json clears comments.
  disk = null;
  await registry.reload();
  expect(registry.list()).toEqual([]);
});

it("rejects duplicate identifiers, unapproved paths, and oversized registries", () => {
  for (const file of [".env", ".git/config.tex", "../outside.tex", "C:/file.tex", "notes.md"]) {
    expect(() => parseComments(serializeComments([{ ...comment, file }]))).toThrow();
  }
  expect(() => parseComments(serializeComments([comment, comment]))).toThrow();
  expect(() =>
    parseComments(serializeComments([{ ...comment, body: "x".repeat(8193) }])),
  ).toThrow();
  expect(() => parseComments(" ".repeat(1024 * 1024 + 1))).toThrow();
});

it("rejects external changes on reload and mutation until the reviewed snapshot is accepted", async () => {
  const { CommentRegistry } = await import("./index");
  let disk = serializeComments([comment]);
  let trusted = disk;
  const storage = {
    read: async () => disk,
    save: async (expected: string | null, value: string) => {
      expect(expected).toBe(disk);
      disk = value;
    },
    trust: {
      matches: async (raw: string | null) => raw === trusted,
      accept: async (raw: string | null) => {
        trusted = raw ?? "";
      },
    },
  };
  const registry = new CommentRegistry(storage);
  await registry.load();
  disk = serializeComments([{ ...comment, body: "externally edited", status: "resolved" }]);
  const reopened = new CommentRegistry(storage);
  await expect(reopened.load()).rejects.toThrow("changed outside OrchestraTeX");
  await expect(registry.resolve(comment.id)).rejects.toThrow("changed outside OrchestraTeX");
  await expect(registry.reload()).rejects.toThrow("changed outside OrchestraTeX");
  expect(registry.list()[0]).toMatchObject({ body: comment.body, status: "open" });
  const displayed = await registry.reviewDisk();
  disk = serializeComments([{ ...comment, body: "changed again" }]);
  await expect(registry.acceptReviewed(displayed)).rejects.toThrow("changed during review");
  await registry.acceptReviewed(await registry.reviewDisk());
  await registry.resolve(comment.id);
  await reopened.reload();
  expect(reopened.list()[0]).toMatchObject({ body: "changed again", status: "resolved" });
});
