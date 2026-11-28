import { describe, expect, it } from "vitest";
import { appendMemory, memoryPrompt, parseMemoryProposals } from "./index";

describe("project memory", () => {
  it("injects only for a new thread with memory enabled", () => {
    expect(memoryPrompt("hello", "notes", true, true).text).toContain(
      "Project memory (user-maintained):\n---\nnotes",
    );
    expect(memoryPrompt("hello", "notes", false, true).text).toBe("hello");
    expect(memoryPrompt("hello", "notes", true, false).text).toBe("hello");
  });
  it("caps memory by UTF-8 bytes without partial characters", () => {
    const result = memoryPrompt("hello", "é".repeat(4097), true, true);
    expect(result.truncated).toBe(true);
    expect(result.text).toContain("é".repeat(4096));
    expect(result.text).not.toContain("�");
  });
  it("parses complete proposal fences and preserves surrounding text", () => {
    expect(
      parseMemoryProposals("Before\n```orchestratex-memory\nUse British spelling\n```\nAfter"),
    ).toEqual([
      { type: "text", text: "Before\n", offset: 0 },
      { type: "proposal", text: "Use British spelling", offset: 7 },
      { type: "text", text: "After", offset: 55 },
    ]);
    expect(parseMemoryProposals("```orchestratex-memory\nincomplete")).toEqual([
      { type: "text", text: "```orchestratex-memory\nincomplete", offset: 0 },
    ]);
  });
  it("appends a dated multiline bullet", () => {
    expect(appendMemory("# Notes\n", "First\nSecond", new Date("2026-11-28T12:00:00Z"))).toBe(
      "# Notes\n\n- 2026-11-28: First\n  Second\n",
    );
  });
});
