import { parseCheckpointMessage } from "@/components/editor/history-diff-utils";
import type { CheckpointInfo } from "@/components/editor/history-workspace";
import type { AgentMessage } from "./types";

function indexThreadTurnCheckpoints(checkpoints: CheckpointInfo[], threadId: string) {
  return new Map(
    checkpoints
      .filter((checkpoint) => {
        const metadata = parseCheckpointMessage(checkpoint.id, checkpoint.message);
        return metadata.kind === "agentTurn" && metadata.threadId === threadId;
      })
      .map((checkpoint) => [checkpoint.id, checkpoint]),
  );
}

export function threadTurnCheckpoints(
  checkpoints: CheckpointInfo[],
  threadId: string,
  messages: AgentMessage[],
) {
  const byId = indexThreadTurnCheckpoints(checkpoints, threadId);
  return messages
    .filter((message) => message.role === "user")
    .flatMap((message) => {
      const before = byId.get(`turn-${message.id}-before`);
      const after = byId.get(`turn-${message.id}-after`);
      return before && after ? [{ message, before, after }] : [];
    });
}

/**
 * Returns true when a completed turn has a `before` snapshot without its `after`
 * snapshot yet, which can happen briefly because `mutate_thread` writes the
 * thread before `capture_turn_checkpoint(..., "after")` finishes.
 */
export function hasPendingAfterCheckpoint(
  checkpoints: CheckpointInfo[],
  threadId: string,
  messages: AgentMessage[],
  status: string,
): boolean {
  if (status === "running" || status === "waiting_input") return false;
  const lastUser = [...messages].reverse().find((message) => message.role === "user");
  if (!lastUser) return false;
  const byId = indexThreadTurnCheckpoints(checkpoints, threadId);
  return byId.has(`turn-${lastUser.id}-before`) && !byId.has(`turn-${lastUser.id}-after`);
}
