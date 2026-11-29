import { describe, expect, it } from "vitest";
import { type DelegateDraft, validateDelegateTask } from "./delegate-task";
import type { ProviderStatus, ThreadSummary } from "./types";

const parent: ThreadSummary = {
  id: "parent",
  projectPath: "/demo",
  workspacePath: "/private/checkout",
  title: "Parent",
  providerId: "claude",
  interactionMode: "plan",
  runtimeMode: "approval-required",
  pinned: false,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
  status: "idle",
  messageCount: 0,
};

const provider: ProviderStatus = {
  id: "codex",
  name: "Codex",
  installed: true,
  authenticated: true,
  loginCommand: "",
  transport: "app-server",
  supportsSteer: true,
  supportsFork: true,
  supportsCompact: true,
  supportsQuestions: true,
  commands: [],
  models: [
    {
      id: "reasoning",
      name: "Reasoning",
      supportsEffort: true,
      supportedEffortLevels: ["low", "high"],
      defaultEffort: "low",
      supportsFastMode: false,
      isDefault: true,
    },
    {
      id: "basic",
      name: "Basic",
      supportsEffort: false,
      supportedEffortLevels: [],
      supportsFastMode: false,
      isDefault: false,
    },
  ],
};

const draft: DelegateDraft = {
  providerId: "codex",
  model: "reasoning",
  reasoningEffort: "high",
  title: "",
  prompt: "  Review citations\nCheck every reference.  ",
};

describe("delegate dispatch validation", () => {
  it("passes the explicit destination and parent identity to IPC", () => {
    expect(validateDelegateTask(parent, [provider], draft)).toEqual({
      projectPath: "/demo",
      parentThreadId: "parent",
      providerId: "codex",
      model: "reasoning",
      reasoningEffort: "high",
      title: "Review citations",
      prompt: "Review citations\nCheck every reference.",
    });
  });

  it("rejects unavailable providers, mismatched models, missing tasks and archived parents", () => {
    expect(() =>
      validateDelegateTask(parent, [{ ...provider, authenticated: false }], draft),
    ).toThrow("provider");
    expect(() => validateDelegateTask(parent, [provider], { ...draft, model: "unknown" })).toThrow(
      "model",
    );
    expect(() => validateDelegateTask(parent, [provider], { ...draft, prompt: "  " })).toThrow(
      "task",
    );
    expect(() => validateDelegateTask({ ...parent, archived: true }, [provider], draft)).toThrow(
      "active thread",
    );
  });

  it("requires an explicit supported effort and omits effort for models without it", () => {
    for (const reasoningEffort of ["", "medium"]) {
      expect(() => validateDelegateTask(parent, [provider], { ...draft, reasoningEffort })).toThrow(
        "effort",
      );
    }
    expect(() => validateDelegateTask(parent, [provider], { ...draft, model: "basic" })).toThrow(
      "effort",
    );
    expect(
      validateDelegateTask(parent, [provider], { ...draft, model: "basic", reasoningEffort: "" })
        .reasoningEffort,
    ).toBeUndefined();
  });
});
