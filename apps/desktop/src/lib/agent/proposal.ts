import type { AgentProviderId } from "./types";

export interface ProposalProvenance {
  checkout: string;
  revision: string;
  threadId: string;
  threadTitle: string;
  providerId: AgentProviderId;
  model: string | null;
  reasoningEffort: string | null;
}

export interface ProposalBuild {
  data: number[];
  previewId: string;
  provenance: ProposalProvenance;
}

export interface ProposalPreview extends Omit<ProposalBuild, "data"> {
  data: Uint8Array;
  baselineId: string;
}

export interface ProposalRevisionReceipt {
  projectPath: string;
  threadId: string;
  messageId: string;
  succeeded: boolean;
}

export function proposalRevisionCheckpoint(
  request: Omit<ProposalRevisionReceipt, "succeeded">,
  receipt: ProposalRevisionReceipt,
): string | null {
  if (
    request.projectPath !== receipt.projectPath ||
    request.threadId !== receipt.threadId ||
    request.messageId !== receipt.messageId
  )
    return null;
  if (!receipt.succeeded)
    throw new Error("The revision did not finish. The previous proposal is still available.");
  return `turn-${receipt.messageId}-after`;
}
