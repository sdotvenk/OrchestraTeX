import { describe, expect, it } from "vitest";
import { buildThreadLineage } from "./thread-lineage";
import { buildThreadSeed, summarizeThreadSeed } from "./thread-seed";
import type { AgentMessage, ThreadSummary } from "./types";

const thread = (id: string, parentThreadId?: string): ThreadSummary => ({
  id,
  parentThreadId,
  projectPath: "/project",
  title: id,
  providerId: "claude",
  interactionMode: "default",
  runtimeMode: "approval-required",
  pinned: false,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
  messageCount: 0,
  status: "idle",
});
const message = (id: string, role: string, text: string): AgentMessage => ({
  id,
  role,
  createdAt: 0,
  changedFiles: [],
  parts: [{ id, type: "text", text }],
});

describe("Chat workspace", () => {
  it("orders descendants under their parent and hides collapsed descendants", () => {
    const threads = [
      thread("child", "root"),
      thread("orphan", "missing"),
      thread("root"),
      thread("grandchild", "child"),
    ];
    expect(buildThreadLineage(threads).map(({ thread, depth }) => [thread.id, depth])).toEqual([
      ["orphan", 0],
      ["root", 0],
      ["child", 1],
      ["grandchild", 2],
    ]);
    expect(buildThreadLineage(threads, new Set(["root"])).map(({ thread }) => thread.id)).toEqual([
      "orphan",
      "root",
    ]);
  });
  it("bounds the latest exchange at the selected message", () => {
    const seed = buildThreadSeed(
      [
        message("1", "user", "old"),
        message("2", "assistant", "answer"),
        message("3", "user", "x".repeat(1500)),
        message("4", "assistant", "later"),
      ],
      "3",
    );
    expect(seed).toContain("answer");
    expect(seed).not.toContain("later");
    expect(seed).not.toContain("old");
    expect(seed.length).toBeLessThan(1300);
  });
  it("falls back when summarization fails or times out", async () => {
    const messages = [message("1", "user", "question")];
    const fallback = buildThreadSeed(messages, "1");
    await expect(
      summarizeThreadSeed(messages, "1", async () => {
        throw new Error("offline");
      }),
    ).resolves.toBe(fallback);
    await expect(summarizeThreadSeed(messages, "1", () => new Promise(() => {}), 1)).resolves.toBe(
      fallback,
    );
  });
});
