import { invoke } from "@tauri-apps/api/core";
import { describe, expect, it, vi } from "vitest";
import {
  acceptReviewedMemory,
  appendMemory,
  approvedFirstTurnPrompt,
  memoryPrompt,
  parseMemoryProposals,
  readApprovedMemory,
  saveMemoryProposal,
} from "./index";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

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

it("excludes external memory across reads and never trusts it through a proposal", async () => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  let disk: string | null = "original project notes";
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command === "read_review_file") return Promise.resolve(disk) as ReturnType<typeof invoke>;
    expect(command).toBe("write_review_file");
    if (!args || !("expected" in args) || !("content" in args)) throw new Error("Invalid write");
    expect(args.expected).toBe(disk);
    disk = String(args.content);
    return undefined;
  });
  try {
    expect((await approvedFirstTurnPrompt("/paper", "Delegate brief")).text).toBe("Delegate brief");
    store.set("orchestratex:memory-enabled:/paper", "true");
    await expect(approvedFirstTurnPrompt("/paper", "Delegate brief")).resolves.toMatchObject({
      text: "Delegate brief",
      needsReview: true,
    });
    await expect(readApprovedMemory("/paper")).resolves.toEqual({
      memory: null,
      needsReview: true,
    });
    await acceptReviewedMemory("/paper", disk);
    await expect(readApprovedMemory("/paper")).resolves.toEqual({
      memory: disk,
      needsReview: false,
    });
    expect((await approvedFirstTurnPrompt("/paper", "Delegate brief")).text).toContain(
      "original project notes",
    );
    disk = "injected notes";
    expect((await approvedFirstTurnPrompt("/paper", "Delegate brief")).text).toBe("Delegate brief");
    await expect(saveMemoryProposal("/paper", "accepted addition")).rejects.toThrow("Review");
    await expect(readApprovedMemory("/paper")).resolves.toEqual({
      memory: null,
      needsReview: true,
    });
    await expect(acceptReviewedMemory("/paper", "outdated preview")).rejects.toThrow("changed");
    await acceptReviewedMemory("/paper", disk);
    await saveMemoryProposal("/paper", "accepted addition");
    await expect(readApprovedMemory("/paper")).resolves.toEqual({
      memory: disk,
      needsReview: false,
    });
  } finally {
    vi.unstubAllGlobals();
  }
});
