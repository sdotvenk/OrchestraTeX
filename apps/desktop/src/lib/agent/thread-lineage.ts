import type { ThreadSummary } from "./types";

/** Flatten visible threads in parent-first order, including orphans and malformed cycles. */
export function buildThreadLineage<T extends ThreadSummary>(
  threads: T[],
  collapsed: Set<string> = new Set(),
  includeArchived = false,
) {
  const visible = threads.filter((thread) => includeArchived || !thread.archived);
  const ids = new Set(visible.map((thread) => thread.id));
  const children = new Map<string, T[]>();
  for (const thread of visible) {
    if (thread.parentThreadId && ids.has(thread.parentThreadId)) {
      const siblings = children.get(thread.parentThreadId) ?? [];
      siblings.push(thread);
      children.set(thread.parentThreadId, siblings);
    }
  }
  const result: { thread: T; depth: number; hasChildren: boolean }[] = [];
  const visited = new Set<string>();
  const visit = (thread: T, depth: number) => {
    if (visited.has(thread.id)) return;
    visited.add(thread.id);
    const descendants = children.get(thread.id) ?? [];
    result.push({ thread, depth, hasChildren: descendants.length > 0 });
    if (!collapsed.has(thread.id)) for (const child of descendants) visit(child, depth + 1);
    else {
      const hide = (id: string) => {
        if (visited.has(id)) return;
        visited.add(id);
        for (const child of children.get(id) ?? []) hide(child.id);
      };
      for (const child of descendants) hide(child.id);
    }
  };
  for (const thread of visible) {
    if (!thread.parentThreadId || !ids.has(thread.parentThreadId)) visit(thread, 0);
  }
  for (const thread of visible) visit(thread, 0);
  return result;
}

export function threadStatusLabel({ status, messageCount, lastTurnCancelled }: ThreadSummary) {
  switch (status) {
    case "running":
    case "retry":
      return "Working";
    case "waiting_input":
      return "Waiting";
    case "error":
      return "Error";
    default:
      if (lastTurnCancelled) return "Cancelled";
      return messageCount > 0 ? "Done" : "Ready";
  }
}

export function threadLineageLabel(thread: ThreadSummary) {
  if (!thread.parentThreadId) return null;
  if (thread.lineageKind === "delegate") return "Delegate";
  if (thread.lineageKind === "fork" || thread.title.endsWith(" (Fork)")) return "Fork";
  return "Child";
}

export function getThreadFamily(active: ThreadSummary, threads: ThreadSummary[]) {
  const byId = new Map(
    threads
      .filter((thread) => thread.projectPath === active.projectPath)
      .map((thread) => [thread.id, thread]),
  );
  const ancestors: ThreadSummary[] = [];
  const seen = new Set([active.id]);
  let parentId = active.parentThreadId;
  while (parentId && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    ancestors.unshift(parent);
    parentId = parent.parentThreadId;
  }
  const children = [...byId.values()].filter(
    (thread) => !thread.archived && !seen.has(thread.id) && thread.parentThreadId === active.id,
  );
  return { ancestors, children };
}
