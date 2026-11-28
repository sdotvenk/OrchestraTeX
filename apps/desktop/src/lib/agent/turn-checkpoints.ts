import { parseCheckpointMessage } from "@/components/editor/history-diff-utils";
import type { CheckpointInfo } from "@/components/editor/history-workspace";
import type { AgentMessage } from "./types";

export function threadTurnCheckpoints(
  checkpoints: CheckpointInfo[],
  threadId: string,
  messages: AgentMessage[],
) {
  const byId = new Map(
    checkpoints
      .filter((checkpoint) => {
        const metadata = parseCheckpointMessage(checkpoint.id, checkpoint.message);
        return metadata.kind === "agentTurn" && metadata.threadId === threadId;
      })
      .map((checkpoint) => [checkpoint.id, checkpoint]),
  );
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) => {
      const before = byId.get(`turn-${message.id}-before`);
      const after = byId.get(`turn-${message.id}-after`);
      return before && after ? [{ message, before, after }] : [];
    });
}
