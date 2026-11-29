import { describe, expect, it } from "vitest";
import {
  activeMention,
  mentionToken,
  replaceMention,
  resolveMentionTarget,
  suggestMentions,
} from "./composer-mentions";
import type { ModelInfo, ProviderStatus } from "./types";
import {
  createInitialAgentState,
  enqueueThreadMessage,
  updateQueuedThreadMessage,
} from "./use-agent-reducer";

const model: ModelInfo = {
  id: "gpt-example",
  name: "GPT Example",
  supportsEffort: true,
  supportedEffortLevels: ["medium", "high"],
  defaultEffort: "medium",
  supportsFastMode: false,
  isDefault: true,
};
const codex: ProviderStatus = {
  id: "codex",
  name: "OpenAI Codex",
  transport: "app-server",
  installed: true,
  authenticated: true,
  loginCommand: "",
  commands: [],
  models: [model],
  supportsSteer: true,
  supportsFork: true,
  supportsCompact: true,
  supportsQuestions: true,
};

describe("composer mentions", () => {
  it("matches an unfinished token at the caret and preserves the surrounding prompt", () => {
    const text = "Ask @coDEX about this";
    const mention = activeMention(text, 7);
    expect(mention).toEqual({ start: 4, end: 10, query: "co" });
    if (!mention) throw new Error("Missing mention");
    expect(replaceMention(text, mention, "@codex/gpt-example").text).toBe(
      "Ask @codex/gpt-example about this",
    );
    expect(replaceMention(text, mention, "").text).toBe("Ask  about this");
    expect(activeMention("me@example", 10)).toBeNull();
  });

  it("keeps project file tokens separate and finds fuzzy agent and model matches", () => {
    expect(suggestMentions("main", ["main.tex"], [codex]).map(mentionToken)).toContain("@main.tex");
    expect(suggestMentions("cdx", [], [codex]).map(mentionToken)).toContain("@codex");
    expect(suggestMentions("gpxmp", [], [codex]).map(mentionToken)).toEqual(["@codex/gpt-example"]);
  });

  it("resolves stable IDs and picks a supported effort from defaults", () => {
    const item = { kind: "agent" as const, label: codex.name, provider: codex };
    expect(
      resolveMentionTarget(item, { models: { codex: "missing" }, efforts: { codex: "high" } }),
    ).toEqual({ providerId: "codex", model: model.id, reasoningEffort: "high" });
    expect(
      resolveMentionTarget({ ...item, model }, { models: {}, efforts: { codex: "low" } })
        ?.reasoningEffort,
    ).toBe("medium");
    expect(
      resolveMentionTarget(
        { ...item, provider: { ...codex, authenticated: false } },
        { models: {}, efforts: {} },
      ),
    ).toBeNull();
  });

  it("retains the original parent, model and effort when the draft and queue content change", () => {
    const destination = { providerId: "codex", model: model.id, reasoningEffort: "high" };
    const state = enqueueThreadMessage(createInitialAgentState(), "parent", "Original", [], "q", {
      destination,
    });
    destination.model = "different-model";
    destination.reasoningEffort = "medium";
    const edited = updateQueuedThreadMessage(state, "parent", "q", "Edited");
    expect(edited.queuesByThread.parent?.[0]).toMatchObject({
      threadId: "parent",
      content: "Edited",
      destination: { providerId: "codex", model: model.id, reasoningEffort: "high" },
    });
  });
});
