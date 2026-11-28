import { describe, expect, it } from "vitest";
import { createSearchPattern, findLineMatches, searchProjectText } from "./project-search";

const defaults = { regex: false, matchCase: false, wholeWord: false };
describe("project search", () => {
  it("escapes literal text and ignores case by default", () => {
    const pattern = createSearchPattern("a.b", defaults);
    expect(pattern && findLineMatches("A.b axb", pattern)).toEqual([{ start: 0, end: 3 }]);
  });
  it("supports regex, case and whole word together", () => {
    const pattern = createSearchPattern("cat|dog", {
      regex: true,
      matchCase: true,
      wholeWord: true,
    });
    expect(pattern && findLineMatches("cat Cat dogs dog", pattern)).toEqual([
      { start: 0, end: 3 },
      { start: 13, end: 16 },
    ]);
  });
  it("reports invalid expressions and handles empty matches", () => {
    expect(() => createSearchPattern("[", { ...defaults, regex: true })).toThrow();
    const pattern = createSearchPattern("^", { ...defaults, regex: true });
    expect(pattern && findLineMatches("text", pattern)).toEqual([{ start: 0, end: 0 }]);
  });
});

it("caps results and matches, truncates previews, and skips empty matches", () => {
  const options = { ...defaults, regex: true };
  const run = (text: string, query: string) =>
    searchProjectText({ path: "a", text, query, options, limit: 2000 });
  expect(run(Array(1100).fill("x").join("\n"), "x")).toHaveLength(1000);
  expect(run("x".repeat(150), "x")[0]?.matches).toHaveLength(100);
  const result = run(`${"a".repeat(150)}x${"b".repeat(150)}`, "x")[0];
  expect(result?.text).toHaveLength(200);
  expect(result?.matches).toEqual([{ start: 80, end: 81 }]);
  expect(run("abc", "^")).toEqual([]);
});
