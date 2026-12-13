import { delegateProviders } from "./delegate-task";
import { formatModelDisplayName } from "./model-display";
import {
  type AgentProviderId,
  type AgentThread,
  agentProviderName,
  type DelegateDestination,
  isAgentProviderId,
  type ModelInfo,
  type ProviderStatus,
  type ThreadSummary,
} from "./types";

export type MentionItem =
  | { kind: "file"; label: string }
  | { kind: "agent"; label: string; provider: ProviderStatus; model?: ModelInfo }
  | { kind: "thread"; label: string; thread: ThreadSummary };

/** Prompt-safe token for a thread: `@thread/<title-slug>`. */
export function threadMentionToken(thread: Pick<ThreadSummary, "id" | "title">) {
  const slug =
    thread.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || thread.id.slice(0, 8);
  return `@thread/${slug}`;
}

export function activeMention(text: string, cursor: number) {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, cursor));
  if (!match) return null;
  const query = match[1] ?? "";
  const start = cursor - query.length - 1;
  // Replace the entire unfinished token when the caret is in its middle.
  const end = cursor + (text.slice(cursor).match(/^[^\s@]*/)?.[0].length ?? 0);
  return { start, end, query };
}

export function replaceMention(
  text: string,
  mention: NonNullable<ReturnType<typeof activeMention>>,
  token: string,
) {
  const prefix = text.slice(0, mention.start) + token;
  const suffix = text.slice(mention.end);
  const separator = token && !/^\s/.test(suffix) ? " " : "";
  return { text: prefix + separator + suffix, cursor: prefix.length + separator.length };
}

export function mentionToken(item: MentionItem) {
  if (item.kind === "file") return `@${item.label}`;
  if (item.kind === "thread") return threadMentionToken(item.thread);
  const provider = `@${item.provider.id}`;
  return item.model ? `${provider}/${item.model.id}` : provider;
}

function fuzzyScore(query: string, value: string) {
  const normalized = value.toLowerCase();
  const direct = normalized.indexOf(query);
  if (direct >= 0) return direct;
  let cursor = 0;
  for (const char of query) {
    const next = normalized.indexOf(char, cursor);
    if (next < 0) return Infinity;
    cursor = next + 1;
  }
  return 100 + cursor;
}

export function suggestMentions(
  query: string,
  files: string[],
  providers: ProviderStatus[],
  threads: readonly ThreadSummary[] = [],
) {
  const normalized = query.toLowerCase();
  const fileItems = files
    .filter((file) => file.toLowerCase().includes(normalized))
    .slice(0, 12)
    .map((label): MentionItem => ({ kind: "file", label }));
  const threadItems = threads
    .filter((thread) => !thread.archived)
    .map((thread) => ({
      item: { kind: "thread", label: thread.title || "Untitled thread", thread } as MentionItem,
      score: Math.min(
        fuzzyScore(normalized, thread.title || ""),
        fuzzyScore(normalized, threadMentionToken(thread).slice(1)),
      ),
    }))
    .filter(({ score }) => Number.isFinite(score))
    .sort((a, b) => a.score - b.score || b.item.label.length - a.item.label.length)
    .slice(0, 5)
    .map(({ item }) => item);
  const groups = providers
    .filter((provider) => isAgentProviderId(provider.id))
    .map((provider) => {
      const agent: MentionItem = { kind: "agent", label: provider.name, provider };
      const items: MentionItem[] = [
        agent,
        ...provider.models.map(
          (model): MentionItem => ({
            kind: "agent",
            label: formatModelDisplayName(model.id, provider.models),
            provider,
            model,
          }),
        ),
      ];
      return items
        .map((item) => ({
          item,
          score: Math.min(
            fuzzyScore(normalized, item.label),
            fuzzyScore(normalized, mentionToken(item).slice(1)),
          ),
        }))
        .filter(({ score }) => Number.isFinite(score))
        .sort((a, b) => a.score - b.score)
        .slice(0, 5);
    });
  groups.sort((a, b) => (a[0]?.score ?? Infinity) - (b[0]?.score ?? Infinity));
  const agentItems = groups.flatMap((group) => group.map(({ item }) => item));
  return [...fileItems, ...agentItems, ...threadItems];
}

/** Thread tokens in `text` that still refer to a thread the user picked. */
export function referencedThreadIds(text: string, refs: Readonly<Record<string, string>>) {
  const words = new Set(text.split(/\s+/));
  return [
    ...new Set(Object.entries(refs).flatMap(([token, id]) => (words.has(token) ? [id] : []))),
  ];
}

const THREAD_CONTEXT_LIMIT = 4000;

/** Summarize a thread for another agent: title, harness, state and its latest reply. */
export function threadContextBlock(thread: AgentThread) {
  const { summary } = thread;
  const reply = [...thread.messages]
    .reverse()
    .find(
      (message) => message.role === "assistant" && message.parts.some((p) => p.type === "text"),
    );
  const text = (reply?.parts ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();
  const clipped =
    text.length > THREAD_CONTEXT_LIMIT ? `${text.slice(0, THREAD_CONTEXT_LIMIT)}\n…` : text;
  const header = `### ${threadMentionToken(summary).slice(1)}: ${summary.title || "Untitled thread"} (${agentProviderName(summary.providerId)}, ${summary.status})`;
  return `${header}\n${clipped || "No reply yet."}`;
}

export function resolveMentionTarget(
  item: Extract<MentionItem, { kind: "agent" }>,
  defaults: {
    models: Partial<Record<AgentProviderId, string>>;
    efforts: Partial<Record<AgentProviderId, string>>;
  },
): DelegateDestination | null {
  const provider = delegateProviders([item.provider])[0];
  if (!provider) return null;
  const model =
    item.model ??
    provider.models.find((m) => m.id === defaults.models[provider.id]) ??
    provider.models.find((m) => m.isDefault) ??
    provider.models[0];
  if (!model) return null;
  const efforts = model.supportedEffortLevels;
  const reasoningEffort =
    [defaults.efforts[provider.id], model.defaultEffort].find(
      (effort) => effort && efforts.includes(effort),
    ) ??
    efforts[0] ??
    "";
  return { providerId: provider.id, model: model.id, reasoningEffort };
}
