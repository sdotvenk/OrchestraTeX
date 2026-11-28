import { describe, expect, it } from "vitest";
import { buildCommentPrompt, createAnchor, type ReviewComment, transitionComments } from "./index";

const text = "one\ntwo\nthree\nfour\nfive\nsix";
const range = { startLine: 3, startCol: 1, endLine: 3, endCol: 6 };
const comment: ReviewComment = {
  id: "a",
  file: "main.tex",
  range,
  ...createAnchor(text, range),
  body: "Clarify this",
  author: "you",
  createdAt: "2026-01-01",
  updatedAt: "2026-01-01",
  status: "open",
  replies: [],
};

describe("comment dispatch", () => {
  it("builds one prompt with reanchored locations and surrounding source", () => {
    const prompt = buildCommentPrompt([
      { comment, text: `new\n${text}` },
      { comment: { ...comment, file: "other.tex" }, text },
    ]);
    expect(prompt).toContain("1. main.tex:4");
    expect(prompt).toContain("2. other.tex:3");
    expect(prompt).toContain("4: three");
    expect(prompt).toContain("Clarify this");
  });
  it("updates only selected comments and records the receiving thread", () => {
    const result = transitionComments([comment, { ...comment, id: "b" }], ["a"], "sent", "thread");
    expect(result[0]).toMatchObject({ status: "sent", threadId: "thread" });
    expect(result[1]?.status).toBe("open");
  });
});
