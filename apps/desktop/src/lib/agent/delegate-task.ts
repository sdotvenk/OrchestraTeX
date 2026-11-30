import {
  type AttachmentInput,
  type DelegateDestination,
  isAgentProviderId,
  type ProviderStatus,
  type ThreadSummary,
} from "./types";

export interface DelegateResult {
  summary: ThreadSummary;
  status: "ready" | "working" | "waiting" | "done" | "error" | "cancelled";
  dispatchError: string | null;
}

export interface DelegateDraft extends DelegateDestination {
  title: string;
  prompt: string;
}

export function delegateProviders(providers: ProviderStatus[]) {
  return providers.filter(
    (provider) =>
      isAgentProviderId(provider.id) &&
      provider.installed &&
      provider.authenticated &&
      provider.models.length > 0,
  );
}

export function validateDelegateTask(
  parent: ThreadSummary,
  providers: ProviderStatus[],
  draft: DelegateDraft,
  attachments: AttachmentInput[] = [],
) {
  if (parent.archived) throw new Error("Open an active thread to delegate.");
  const provider = delegateProviders(providers).find((item) => item.id === draft.providerId);
  if (!provider) throw new Error("Choose an available provider.");
  const model = provider.models.find((item) => item.id === draft.model);
  if (!model) throw new Error("Choose a model for this provider.");
  const efforts = model.supportedEffortLevels;
  if (efforts.length ? !efforts.includes(draft.reasoningEffort) : Boolean(draft.reasoningEffort)) {
    throw new Error("Choose an effort supported by this model.");
  }
  const prompt = draft.prompt.trim();
  if (!prompt && !attachments.length) throw new Error("Enter a task.");
  return {
    projectPath: parent.projectPath,
    parentThreadId: parent.id,
    providerId: provider.id,
    model: model.id,
    reasoningEffort: draft.reasoningEffort || undefined,
    title: draft.title.trim() || prompt.split("\n")[0]?.slice(0, 48),
    prompt,
    ...(draft.separateCopy && { separateCopy: true }),
  };
}
