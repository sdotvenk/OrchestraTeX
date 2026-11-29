import { describe, expect, it } from "vitest";
import {
  buildScoreLanes,
  capScoreLanes,
  createScoreCollector,
  SCORE_WINDOW_MS,
  type ScoreMark,
  scopeScoreLanes,
  scoreTurnId,
} from "./score";
import type { AgentPart, ThreadSummary } from "./types";

const baseThread: ThreadSummary = {
  id: "codex",
  projectPath: "/paper",
  title: "Review sections",
  providerId: "codex",
  interactionMode: "default",
  runtimeMode: "approval-required",
  pinned: false,
  archived: false,
  createdAt: 10,
  updatedAt: 100,
  messageCount: 1,
  status: "idle",
};

const readPart: Extract<AgentPart, { type: "tool" }> = {
  type: "tool",
  id: "read-part",
  callId: "call",
  tool: "read",
  status: "running",
  input: { path: "main.tex" },
};

describe("Score lanes", () => {
  it("holds the first receipt time, backfills path and isolates concurrent projects", () => {
    const score = createScoreCollector();
    const readUpdate = {
      type: "partUpdated" as const,
      threadId: baseThread.id,
      messageId: "msg",
      part: readPart,
    };
    score.ingest("/paper", readUpdate, 100);
    score.ingest("/other", readUpdate, 120);
    score.ingest(
      "/paper",
      { ...readUpdate, part: { ...readPart, filePath: "main.tex", status: "completed" } },
      130,
    );
    score.recordUser({ id: "build", projectPath: "/paper", kind: "compile", at: 200 });

    const threads = [
      baseThread,
      { ...baseThread, id: "claude", providerId: "claude" as const, status: "running" },
      { ...baseThread, id: "other", projectPath: "/other", status: "running" },
      { ...baseThread, id: "old" },
    ];
    const end = 250;
    const lanes = buildScoreLanes("/paper", threads, score.snapshot(end), 1, end);
    expect(lanes.map((lane) => [lane.id, lane.marks.length])).toEqual([
      ["codex", 1],
      ["claude", 0],
      ["you", 1],
    ]);
    expect(lanes[0]?.marks[0]).toMatchObject({ kind: "read", filePath: "main.tex", at: 100 });
    expect(lanes[2]?.marks[0]).toMatchObject({ kind: "compile", at: 200, threadId: null });
  });

  it("keeps a long-running wait visible and preserves explicit approval after resolution", () => {
    const score = createScoreCollector();
    score.ingest(
      "/paper",
      {
        type: "interactionRequested",
        threadId: baseThread.id,
        interaction: { kind: "question", id: "wait", threadId: baseThread.id, questions: [] },
      },
      50,
    );
    const end = SCORE_WINDOW_MS + 100;
    expect(
      buildScoreLanes("/paper", [baseThread], score.snapshot(end), 100, end)[0]?.marks[0],
    ).toMatchObject({ waitState: "waiting", at: 50 });
    score.approve("/paper", baseThread.id, "wait");
    score.ingest(
      "/paper",
      { type: "interactionResolved", threadId: baseThread.id, interactionId: "wait" },
      75,
    );
    expect(score.snapshot(80)[0]?.waitState).toBe("approved");
    expect(score.snapshot(end)).toEqual([]);
  });

  it("reconciles host audit updates and ignores provider names that imitate them", () => {
    const score = createScoreCollector();
    const part = { ...readPart, tool: "delegation.delegate", input: {} };
    const update = { type: "partUpdated" as const, threadId: baseThread.id, messageId: "audit" };
    score.ingest("/paper", { ...update, part }, 100);
    expect(score.snapshot(101)).toEqual([]);
    score.ingest("/paper", { ...update, part: { ...part, orchestrationAudit: true } }, 102);
    score.ingest(
      "/paper",
      { ...update, part: { ...part, status: "completed", orchestrationAudit: true } },
      103,
    );
    expect(score.snapshot(104)).toMatchObject([
      { kind: "orchestration", at: 102, toolStatus: "completed" },
    ]);
  });

  it("skips unsupported, pending and failed tool activity", () => {
    const score = createScoreCollector();
    for (const part of [
      { ...readPart, tool: "mcp" },
      { ...readPart, status: "pending" },
      { ...readPart, status: "error" },
    ]) {
      score.ingest(
        "/paper",
        { type: "partUpdated", threadId: baseThread.id, messageId: "prompt", part },
        100,
      );
    }
    expect(score.snapshot(101)).toEqual([]);
  });
});

describe("Score edit activity", () => {
  it("keeps one mark per tool and project file, backfills ranges and drops failed tools", () => {
    const score = createScoreCollector();
    const event = {
      type: "partUpdated" as const,
      threadId: baseThread.id,
      messageId: "assistant",
      part: { ...readPart, tool: "apply_patch", input: {} },
    };
    score.ingest("/paper", event, 100, "/checkout");
    const completed = {
      ...event,
      part: {
        ...event.part,
        status: "completed",
        parentToolCallId: "delegate",
        input: {
          changes: [
            { path: "/checkout/main.tex", diff: "@@ -4,2 +4,3 @@ Results" },
            { path: "./main.tex" },
            { path: "methods.tex", diff: "@@ -9 +9 @@ Methods" },
            { path: "/outside/notes.txt" },
          ],
        },
      },
    };
    expect(score.ingest("/paper", completed, 200, "/checkout")).toBe(true);
    expect(score.ingest("/paper", completed, 300, "/checkout")).toBe(false);
    const marks = score.snapshot(300);
    expect(marks.map(({ filePath, lines }) => [filePath, lines])).toEqual([
      ["main.tex", "4–6"],
      ["methods.tex", "9"],
    ]);
    expect(marks[0]).toMatchObject({ at: 100, messageId: "assistant", parentCallId: "delegate" });
    const lanes = buildScoreLanes("/paper", [baseThread], marks, 0, 300);
    expect(lanes.map(({ title, marks }) => [title, marks.length])).toEqual([
      ["Review sections", 0],
      ["Review sections · Subagent 1", 2],
      ["You", 0],
    ]);
    score.ingest("/paper", { ...event, part: { ...event.part, status: "error" } }, 301);
    expect(score.snapshot(301)).toEqual([]);
  });

  it("shows descendants and the user while excluding siblings in the current chat scope", () => {
    const threads = [
      baseThread,
      { ...baseThread, id: "child", parentThreadId: baseThread.id },
      { ...baseThread, id: "grandchild", parentThreadId: "child" },
      { ...baseThread, id: "sibling" },
    ].map((thread) => ({ ...thread, status: "running" }));
    const lanes = buildScoreLanes("/paper", threads, [], 0, 200);
    expect(scopeScoreLanes(lanes, threads, baseThread.id).map((lane) => lane.id)).toEqual([
      baseThread.id,
      "child",
      "grandchild",
      "you",
    ]);
    expect(scopeScoreLanes(lanes, threads, null)).toEqual(lanes);
  });

  it("caps the total rendered marks and keeps the latest edits and pending questions", () => {
    const marks: ScoreMark[] = Array.from({ length: 180 }, (_, at) => ({
      id: String(at),
      projectPath: "/paper",
      threadId: null,
      at,
      kind: "edit",
    }));
    marks.push({
      id: "wait",
      projectPath: "/paper",
      threadId: baseThread.id,
      at: 0,
      kind: "wait",
      waitState: "waiting",
    });
    const rendered = capScoreLanes(buildScoreLanes("/paper", [baseThread], marks, 0, 200)).flatMap(
      (lane) => lane.marks,
    );
    expect(rendered).toHaveLength(160);
    expect(rendered.map((mark) => mark.id)).toContain("wait");
    expect(rendered.at(-1)?.id).toBe("179");
    expect(rendered.map((mark) => mark.id)).not.toContain("0");
  });

  it("locates the user message for the edit's turn even after later replies", () => {
    const messages = ["first", "edit", "second", "reply"].map((id, index) => ({
      id,
      role: index % 2 === 0 ? "user" : "assistant",
      createdAt: index,
      changedFiles: [],
      parts: [],
    }));
    expect(scoreTurnId(messages, "edit")).toBe("first");
    expect(scoreTurnId(messages, "missing")).toBeUndefined();
  });
});
