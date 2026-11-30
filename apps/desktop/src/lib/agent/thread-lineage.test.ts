import { describe, expect, it } from "vitest";
import {
  buildThreadLineage,
  getThreadFamily,
  threadLineageLabel,
  threadStatusLabel,
} from "./thread-lineage";
import { filterThreadsForSearch } from "./thread-search";
import type { ThreadSummary } from "./types";

function thread(id: string, patch: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id,
    title: id,
    projectPath: "/demo",
    providerId: "codex",
    interactionMode: "default",
    runtimeMode: "approval-required",
    pinned: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    messageCount: 0,
    status: "idle",
    ...patch,
  };
}

describe("thread lineage", () => {
  it("keeps nested children with their ancestors and respects collapsed branches", () => {
    const root = thread("root");
    const child = thread("child", { parentThreadId: root.id, lineageKind: "delegate" });
    const fork = thread("fork", { parentThreadId: child.id, lineageKind: "fork" });
    const orphan = thread("orphan", { parentThreadId: "missing" });
    const archived = thread("archived", { parentThreadId: root.id, archived: true });
    const threads = [fork, child, root, orphan, archived];
    expect(buildThreadLineage(threads).map(({ thread, depth }) => [thread.id, depth])).toEqual([
      ["root", 0],
      ["child", 1],
      ["fork", 2],
      ["orphan", 0],
    ]);
    expect(buildThreadLineage(threads, new Set(["root"])).map(({ thread }) => thread.id)).toEqual([
      "root",
      "orphan",
    ]);
    expect(getThreadFamily(child, threads)).toEqual({ ancestors: [root], children: [fork] });
  });

  it("keeps archived parents reachable and handles malformed relationships", () => {
    const active = thread("active", { parentThreadId: "parent" });
    const parent = thread("parent", { parentThreadId: active.id, archived: true });
    const archivedChild = thread("archived", { parentThreadId: active.id, archived: true });
    const foreignChild = thread("foreign", { parentThreadId: active.id, projectPath: "/other" });
    expect(getThreadFamily(active, [active, parent, archivedChild, foreignChild])).toEqual({
      ancestors: [parent],
      children: [],
    });
    expect(buildThreadLineage([active, { ...parent, archived: false }])).toHaveLength(2);
  });

  it("matches titles case-insensitively and retains only the matching branches", () => {
    const root = thread("root");
    const middle = thread("middle", { parentThreadId: "root" });
    const match = thread("m", { title: "Check References", parentThreadId: "middle" });
    const sibling = thread("sibling", { parentThreadId: "middle", lastPreview: "references" });
    const archived = thread("archived", {
      title: "Old references",
      parentThreadId: "root",
      archived: true,
    });
    const crossProject = thread("cross", {
      title: "Other references",
      projectPath: "/different",
      parentThreadId: "sibling",
    });
    const threads = [match, archived, sibling, root, middle, crossProject];
    const ids = (includeArchived: boolean) =>
      filterThreadsForSearch(threads, " ReFeReNcEs ", includeArchived).map((item) => item.id);
    expect(ids(false)).toEqual(["m", "root", "middle", "cross"]);
    expect(ids(true)).toEqual(["m", "archived", "root", "middle", "cross"]);
    expect(buildThreadLineage(filterThreadsForSearch(threads, "references", false))).toMatchObject([
      { thread: { id: "root" }, depth: 0 },
      { thread: { id: "middle" }, depth: 1 },
      { thread: { id: "m" }, depth: 2 },
      { thread: { id: "cross" }, depth: 0 },
    ]);
  });

  it("labels persisted relationships, legacy forks and thread states", () => {
    expect(threadLineageLabel(thread("root"))).toBeNull();
    expect(
      threadLineageLabel(
        thread("d", { parentThreadId: "root", lineageKind: "delegate", title: "Task (Fork)" }),
      ),
    ).toBe("Delegate");
    expect(threadLineageLabel(thread("f", { parentThreadId: "root", lineageKind: "fork" }))).toBe(
      "Fork",
    );
    expect(
      threadLineageLabel(thread("old", { parentThreadId: "root", title: "Task (Fork)" })),
    ).toBe("Fork");
    expect(threadLineageLabel(thread("old", { parentThreadId: "root" }))).toBe("Child");
    expect(threadStatusLabel(thread("ready"))).toBe("Ready");
    expect(threadStatusLabel(thread("done", { messageCount: 2 }))).toBe("Done");
    expect(threadStatusLabel(thread("running", { status: "running" }))).toBe("Working");
    expect(threadStatusLabel(thread("retry", { status: "retry" }))).toBe("Working");
    expect(threadStatusLabel(thread("waiting", { status: "waiting_input" }))).toBe("Waiting");
    expect(threadStatusLabel(thread("error", { status: "error" }))).toBe("Error");
  });
});
