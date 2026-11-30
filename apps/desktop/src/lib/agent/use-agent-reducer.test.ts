import { describe, expect, it } from "vitest";
import type { AgentThread, ThreadSummary } from "./types";
import { normalizeAgentThread, resolvePreferredEffort } from "./use-agent";
import {
  applyAgentStreamEvent,
  applyPartDeltas,
  createInitialAgentState,
  enqueueThreadMessage,
  removeQueuedThreadMessage,
  updateQueuedThreadMessage,
} from "./use-agent-reducer";

function makeSummary(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: "thread-1",
    projectPath: "/tmp/paper",
    title: "Test Thread",
    providerId: "claude",
    providerSessionId: null,
    model: "sonnet",
    reasoningEffort: "high",
    interactionMode: "default",
    runtimeMode: "auto-accept-edits",
    pinned: false,
    archived: false,
    createdAt: 1000,
    updatedAt: 1000,
    messageCount: 0,
    lastPreview: null,
    status: "idle",
    ...overrides,
  };
}

function makeThread(summary = makeSummary()): AgentThread {
  return {
    summary,
    messages: [
      {
        id: "msg-1",
        role: "assistant",
        createdAt: 1000,
        completedAt: null,
        providerId: "claude",
        model: "sonnet",
        parts: [{ type: "text", id: "part-1", text: "Hello" }],
        changedFiles: [],
        error: null,
      },
    ],
    usage: null,
    tasks: [],
    pendingInteraction: null,
  };
}

describe("use-agent-reducer", () => {
  it("records a failure against the identified message even when another thread is selected", () => {
    const activeThread = makeThread(makeSummary({ id: "other-thread" }));
    const state = { ...createInitialAgentState(), activeThread };
    const failed = applyAgentStreamEvent(state, {
      type: "turnStatus",
      threadId: "thread-1",
      messageId: "failed-prompt",
      status: "error",
      error: "Provider exited",
    });
    expect(failed.activeThread).toBe(activeThread);
    expect(failed.error).toBeNull();
    expect(failed.turnErrors).toEqual({ "thread-1": { "failed-prompt": "Provider exited" } });

    const retry = applyAgentStreamEvent(failed, {
      type: "turnStatus",
      threadId: "thread-1",
      messageId: "new-turn",
      status: "retry",
      error: "Reconnecting",
    });
    expect(retry.turnErrors).toBe(failed.turnErrors);
  });

  it("keeps errors without a message ID off earlier successful turns", () => {
    const activeThread = makeThread();
    const failed = applyAgentStreamEvent(
      { ...createInitialAgentState(), activeThread },
      {
        type: "turnStatus",
        threadId: activeThread.summary.id,
        status: "error",
        error: "Could not load provider",
      },
    );
    expect(failed.error).toBe("Could not load provider");
    expect(failed.turnErrors).toEqual({});
    expect(failed.activeThread?.messages).toBe(activeThread.messages);
  });

  it("batches part deltas onto the active thread message parts", () => {
    let state = createInitialAgentState();
    state = {
      ...state,
      threads: [makeSummary()],
      activeThread: makeThread(),
    };

    state = applyPartDeltas(state, [
      {
        threadId: "thread-1",
        messageId: "msg-1",
        partId: "part-1",
        partType: "text",
        delta: " world",
      },
      {
        threadId: "thread-1",
        messageId: "msg-1",
        partId: "part-1",
        partType: "text",
        delta: "!",
      },
      {
        threadId: "thread-1",
        messageId: "msg-1",
        partId: "reason-1",
        partType: "reasoning",
        delta: "Thinking...",
      },
    ]);

    const msg = state.activeThread?.messages[0];
    expect(msg?.parts).toEqual([
      { type: "text", id: "part-1", text: "Hello world!" },
      { type: "reasoning", id: "reason-1", text: "Thinking..." },
    ]);
  });

  it("tracks completed file-modifying tools in message changedFiles", () => {
    let state = createInitialAgentState();
    state = {
      ...state,
      threads: [makeSummary()],
      activeThread: makeThread(),
    };

    state = applyAgentStreamEvent(state, {
      type: "partUpdated",
      threadId: "thread-1",
      messageId: "msg-1",
      part: {
        type: "tool",
        id: "tool-1",
        callId: "call-1",
        tool: "Edit",
        title: "sections/intro.tex",
        status: "completed",
        input: { file_path: "sections/intro.tex" },
        output: "Updated",
        filePath: "sections/intro.tex",
      },
    });

    expect(state.activeThread?.messages[0]?.changedFiles).toEqual(["sections/intro.tex"]);
  });

  it("sets and clears pending interactions cleanly", () => {
    let state = createInitialAgentState();
    state = {
      ...state,
      threads: [makeSummary()],
      activeThread: makeThread(),
    };

    state = applyAgentStreamEvent(state, {
      type: "interactionRequested",
      threadId: "thread-1",
      interaction: {
        kind: "question",
        id: "q-1",
        threadId: "thread-1",
        questions: [
          {
            id: "Select engine",
            header: "Compiler",
            question: "Select engine",
            options: [{ label: "latexmk", description: "Default" }],
            multiSelect: false,
            isOther: true,
            isSecret: false,
          },
        ],
      },
    });

    expect(state.activeThread?.summary.status).toBe("waiting_input");
    expect(state.activeThread?.pendingInteraction?.id).toBe("q-1");

    state = applyAgentStreamEvent(state, {
      type: "interactionResolved",
      threadId: "thread-1",
      interactionId: "q-1",
    });
    expect(state.activeThread?.pendingInteraction).toBeNull();
  });

  it("manages per-thread queued messages", () => {
    let state = createInitialAgentState();
    state = enqueueThreadMessage(state, "thread-1", "First", [], "q-1", {
      displayText: "Short figure",
      displayLabel: "Figure request",
    });
    state = enqueueThreadMessage(state, "thread-1", "Second", [], "q-2");
    expect(state.queuesByThread["thread-1"]).toHaveLength(2);
    expect(state.queuesByThread["thread-1"]?.[0]?.displayText).toBe("Short figure");
    expect(state.queuesByThread["thread-1"]?.[0]?.displayLabel).toBe("Figure request");

    state = updateQueuedThreadMessage(state, "thread-1", "q-2", "Second edited");
    expect(state.queuesByThread["thread-1"]?.[1]?.content).toBe("Second edited");

    state = removeQueuedThreadMessage(state, "thread-1", "q-1");
    expect(state.queuesByThread["thread-1"]?.map((q) => q.id)).toEqual(["q-2"]);
  });

  it("preserves queued routing and attachment bytes across serialization and edits", () => {
    const target = {
      id: "queue-id",
      providerId: "codex" as const,
      workspace: "/paper/copy",
      model: "original",
      reasoningEffort: "high",
    };
    const attachment = { filename: "notes.tex", mime: "application/x-tex", dataUrl: "original" };
    const state = enqueueThreadMessage(
      createInitialAgentState(),
      "thread-1",
      "Draft",
      [attachment],
      target.id,
      { target },
    );
    target.model = "changed";
    attachment.dataUrl = "replaced";
    const restored: typeof state.queuesByThread = JSON.parse(JSON.stringify(state.queuesByThread));
    const edited = updateQueuedThreadMessage(
      { ...state, queuesByThread: restored },
      "thread-1",
      target.id,
      "Edited",
    );
    expect(edited.queuesByThread["thread-1"]?.[0]).toMatchObject({
      id: target.id,
      content: "Edited",
      target: { model: "original", workspace: "/paper/copy" },
      attachments: [{ dataUrl: "original" }],
    });
  });

  it("normalizes partial thread payloads missing tasks, messages, or parts", () => {
    const partial = {
      summary: makeSummary(),
      messages: [
        {
          id: "m1",
          role: "assistant",
          createdAt: 1000,
        },
      ],
    } as unknown as AgentThread;

    const normalized = normalizeAgentThread(partial);
    expect(normalized.tasks).toEqual([]);
    expect(normalized.pendingInteraction).toBeNull();
    expect(normalized.messages).toHaveLength(1);
    expect(normalized.messages[0]?.parts).toEqual([]);
    expect(normalized.messages[0]?.changedFiles).toEqual([]);

    const withoutMessages = { summary: makeSummary() } as unknown as AgentThread;
    expect(normalizeAgentThread(withoutMessages).messages).toEqual([]);
    expect(normalizeAgentThread(withoutMessages).tasks).toEqual([]);
  });

  it("resolves preferred reasoning effort with fallback when saved effort is unsupported", () => {
    const model = {
      supportsEffort: true,
      defaultEffort: "medium",
      supportedEffortLevels: ["low", "medium", "high"],
    };
    expect(resolvePreferredEffort(model, undefined, "xhigh")).toBe("medium");
    expect(resolvePreferredEffort(model, undefined, "high")).toBe("high");
    expect(resolvePreferredEffort(model, "low", "high")).toBe("low");
    expect(resolvePreferredEffort({ supportsEffort: false }, "high", "medium")).toBeUndefined();
  });
});
