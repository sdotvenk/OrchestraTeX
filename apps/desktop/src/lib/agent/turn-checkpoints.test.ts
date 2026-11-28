import { describe, expect, it } from "vitest";
import type { CheckpointInfo } from "@/components/editor/history-workspace";
import { threadTurnCheckpoints } from "./turn-checkpoints";
import type { AgentMessage } from "./types";

const checkpoint = (id: string, threadId: string): CheckpointInfo => ({
  id,
  refName: "",
  commitOid: "",
  treeOid: "",
  createdAt: "",
  message: JSON.stringify({ type: "agentTurn", threadId }),
});
const message = (id: string, role = "user"): AgentMessage => ({
  id,
  role,
  createdAt: 0,
  parts: [],
  changedFiles: [],
});

describe("thread turn checkpoints", () => {
  it("pairs completed snapshots in message order and excludes other threads and incomplete turns", () => {
    const checkpoints = [
      checkpoint("turn-b-after", "t"),
      checkpoint("turn-a-before", "t"),
      checkpoint("turn-a-after", "t"),
      checkpoint("turn-b-before", "other"),
      checkpoint("turn-c-before", "t"),
    ];
    expect(
      threadTurnCheckpoints(checkpoints, "t", [
        message("a"),
        message("answer", "assistant"),
        message("b"),
        message("c"),
      ]).map((turn) => turn.message.id),
    ).toEqual(["a"]);
  });
});
