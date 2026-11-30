import { expect, it } from "vitest";
import type { AgentMessage } from "./types";
import { turnBuildAnchors } from "./use-turn-builds";

function message(id: string, role: AgentMessage["role"]): AgentMessage {
  return { id, role, createdAt: 0, parts: [], changedFiles: [] };
}

it("anchors results to the last assistant message for each answered prompt", () => {
  const messages = [
    message("intro", "assistant"),
    message("one", "user"),
    message("first-reply", "assistant"),
    message("final-reply", "assistant"),
    message("tool", "tool"),
    message("unanswered", "user"),
    message("two", "user"),
    message("second-reply", "assistant"),
  ];
  expect([...turnBuildAnchors(messages)]).toEqual([
    ["final-reply", "one"],
    ["second-reply", "two"],
  ]);
});
