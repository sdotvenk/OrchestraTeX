import { describe, expect, it } from "vitest";
import { createSearchPattern, findLineMatches } from "./project-search";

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
