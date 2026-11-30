import { isAgentProviderId, type ThreadSummary } from "./types";

export interface MessageSearchHit {
  threadId: string;
  messageId: string;
  snippet: string;
}

export interface MessageSearchResults {
  hits: MessageSearchHit[];
  limited: boolean;
}

export interface MessageSearchTarget {
  projectPath: string;
  threadId: string;
  messageId: string;
}

export function isSearchableThread(thread: ThreadSummary) {
  return isAgentProviderId(thread.providerId);
}

export function filterThreadsForSearch<T extends ThreadSummary>(
  threads: T[],
  query: string,
  includeArchived: boolean,
  matchesFilter: (thread: T) => boolean = () => true,
) {
  const needle = query.trim().toLowerCase();
  const visible = threads.filter(
    (thread) => isSearchableThread(thread) && (includeArchived || !thread.archived),
  );
  const byId = new Map(visible.map((thread) => [thread.id, thread]));
  const retained = new Set<string>();
  for (const thread of visible) {
    if (!matchesFilter(thread) || !thread.title.toLowerCase().includes(needle)) continue;
    let ancestor: T | undefined = thread;
    while (ancestor && ancestor.projectPath === thread.projectPath && !retained.has(ancestor.id)) {
      retained.add(ancestor.id);
      ancestor = ancestor.parentThreadId ? byId.get(ancestor.parentThreadId) : undefined;
    }
  }
  return visible.filter((thread) => retained.has(thread.id));
}
