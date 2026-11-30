import { describe, expect, it } from "vitest";
import { proposalRevisionCheckpoint } from "./proposal";

describe("proposal revision", () => {
  const request = { projectPath: "/paper", threadId: "proposal-thread", messageId: "feedback" };

  it("rebuilds only the checkpoint produced for the matching feedback", () => {
    expect(
      proposalRevisionCheckpoint(request, { ...request, threadId: "other", succeeded: true }),
    ).toBeNull();
    expect(
      proposalRevisionCheckpoint(request, { ...request, messageId: "old", succeeded: true }),
    ).toBeNull();
    expect(proposalRevisionCheckpoint(request, { ...request, succeeded: true })).toBe(
      "turn-feedback-after",
    );
  });

  it("keeps the previous proposal when the revision fails", () => {
    expect(() => proposalRevisionCheckpoint(request, { ...request, succeeded: false })).toThrow(
      "previous proposal",
    );
  });
});
