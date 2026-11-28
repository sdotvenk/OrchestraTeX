import type { ThreadSummary } from "./types";

/** Flatten visible threads in parent-first order, including orphans and malformed cycles. */
export function buildThreadLineage(threads: ThreadSummary[], collapsed: Set<string> = new Set()) {
  const visible = threads.filter((thread) => !thread.archived);
  const ids = new Set(visible.map((thread) => thread.id));
  const children = new Map<string, ThreadSummary[]>();
  for (const thread of visible) {
    if (thread.parentThreadId && ids.has(thread.parentThreadId)) {
      const siblings = children.get(thread.parentThreadId) ?? [];
      siblings.push(thread);
      children.set(thread.parentThreadId, siblings);
    }
  }
  const result: { thread: ThreadSummary; depth: number; hasChildren: boolean }[] = [];
  const visited = new Set<string>();
  const visit = (thread: ThreadSummary, depth: number) => {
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
