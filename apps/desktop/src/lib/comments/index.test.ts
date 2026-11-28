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
