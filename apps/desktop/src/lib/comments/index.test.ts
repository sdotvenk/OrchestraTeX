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
    createDirectory: async () => {},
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
