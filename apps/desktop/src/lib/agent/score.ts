import { pathsEqual } from "@/lib/path";
import { editToolPaths, projectRelativePath } from "./edit-attribution";
import type {
  AgentMessage,
  AgentPart,
  AgentProviderId,
  AgentStreamEvent,
  ThreadSummary,
} from "./types";

export const SCORE_WINDOW_MS = 15 * 60 * 1000;

const MAX_SCORE_MARKS = 160;

export type ScoreKind = "read" | "edit" | "compile" | "wait" | "orchestration";
export interface ScoreMark {
  id: string;
  projectPath: string;
  threadId: string | null;
  kind: ScoreKind;
  at: number;
  filePath?: string;
  callId?: string;
  messageId?: string;
  parentCallId?: string;
  lines?: string;
  waitState?: "waiting" | "approved" | "resolved";
  toolStatus?: string;
  toolTitle?: string;
  turnBuild?: boolean;
}
export interface ScoreLane {
  id: string;
  title: string;
  provider: AgentProviderId | "you";
  nested?: boolean;
  shortTitle?: string;
  marks: ScoreMark[];
}

/** Only classify explicit tool names and commands; unknown activity stays out of the Score. */
export function classifyScoreTool(
  part: Extract<AgentPart, { type: "tool" }>,
): Exclude<ScoreKind, "wait"> | undefined {
  if (part.orchestrationAudit === true) return "orchestration";
  const name = part.tool.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (/^(read|readfile|view|cat)$/.test(name)) return "read";
  if (/^(edit|editfile|write|writefile|applypatch|multiedit|notebookedit|delete)$/.test(name))
    return "edit";
  const command = typeof part.input.command === "string" ? part.input.command : "";
  if (
    /^(compile|latexcompile)$/.test(name) ||
    (/^(bash|shell|terminal|exec|execute|command)$/.test(name) &&
      /(?:^|[\s;&|])(latexmk|pdflatex|xelatex|lualatex|tectonic)(?:\s|$)/.test(command))
  )
    return "compile";
  return undefined;
}

function diffLines(diff?: string | null): string | undefined {
  const ranges = new Set<string>();
  for (const match of (diff ?? "").matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Math.max(1, Number(match[1]));
    const count = Number(match[2] ?? 1);
    ranges.add(count > 1 ? `${start}–${start + count - 1}` : String(start));
    if (ranges.size === 3) return `${[...ranges].slice(0, 2).join(", ")}, …`;
  }
  return [...ranges].join(", ") || undefined;
}

export function scoreTurnId(messages: readonly AgentMessage[], messageId: string) {
  const index = messages.findIndex((message) => message.id === messageId);
  for (let cursor = index; cursor >= 0; cursor--) {
    const message = messages[cursor];
    if (message?.role === "user") return message.id;
  }
  return undefined;
}

/** Feed events at the IPC listener, before reducing them into thread state. */
export function createScoreCollector() {
  const marks = new Map<string, ScoreMark>();
  const toolMarks = new Map<string, ScoreMark[]>();
  return {
    ingest(projectPath: string, event: AgentStreamEvent, at = Date.now(), workspace = projectPath) {
      let changed = false;
      const addPart = (threadId: string, messageId: string, part: AgentPart) => {
        if (part.type !== "tool") return;
        const kind = classifyScoreTool(part);
        if (!kind) return;
        const key = JSON.stringify([projectPath, threadId, messageId, part.callId, kind]);
        const previous = toolMarks.get(key) ?? [];
        if (part.status === "error" && kind !== "orchestration") {
          for (const mark of previous) changed = marks.delete(mark.id) || changed;
          toolMarks.delete(key);
          return;
        }
        if (kind !== "orchestration" && part.status !== "running" && part.status !== "completed")
          return;

        const inputPath =
          part.filePath ?? part.input.file_path ?? part.input.filePath ?? part.input.path;
        const paths =
          kind === "edit" ? editToolPaths(part) : typeof inputPath === "string" ? [inputPath] : [];
        const relative = (path: string) =>
          projectRelativePath(workspace, path) ?? projectRelativePath(projectPath, path);
        const files = new Map<string | undefined, string | undefined>(
          previous.filter((mark) => mark.filePath).map((mark) => [mark.filePath, mark.lines]),
        );
        const changes = Array.isArray(part.input.changes) ? part.input.changes : [];
        for (const path of paths) {
          const file = relative(path);
          if (!file) continue;
          const change = changes.find(
            (item: unknown): item is { path: string; diff?: unknown } =>
              typeof item === "object" &&
              item !== null &&
              "path" in item &&
              typeof item.path === "string" &&
              relative(item.path) === file,
          );
          const patch =
            typeof change?.diff === "string"
              ? change.diff
              : paths.length === 1
                ? part.diff
                : undefined;
          files.set(file, (kind === "edit" ? diffLines(patch) : undefined) ?? files.get(file));
        }
        if (!files.size) {
          // A named external file is outside the project; an incomplete tool event can be backfilled.
          if (paths.length) return;
          files.set(undefined, undefined);
        }
        const next = [...files].map(([filePath, lines]) => ({
          id: JSON.stringify([key, filePath]),
          projectPath,
          threadId,
          kind,
          at: previous[0]?.at ?? at,
          callId: part.callId,
          messageId,
          parentCallId: part.parentToolCallId ?? previous[0]?.parentCallId,
          filePath,
          lines,
          toolStatus: kind === "orchestration" ? part.status : undefined,
          toolTitle: kind === "orchestration" ? (part.title ?? undefined) : undefined,
        }));
        if (
          next.length === previous.length &&
          next.every(
            (mark, i) =>
              mark.id === previous[i]?.id &&
              mark.lines === previous[i]?.lines &&
              mark.parentCallId === previous[i]?.parentCallId &&
              mark.toolStatus === previous[i]?.toolStatus,
          )
        )
          return;
        for (const mark of previous) marks.delete(mark.id);
        for (const mark of next) marks.set(mark.id, mark);
        toolMarks.set(key, next);
        changed = true;
      };
      if (event.type === "partUpdated") addPart(event.threadId, event.messageId, event.part);
      if (event.type === "messageAdded")
        for (const part of event.message.parts) addPart(event.threadId, event.message.id, part);
      if (event.type === "interactionRequested") {
        const id = JSON.stringify([projectPath, event.threadId, "wait", event.interaction.id]);
        if (!marks.has(id)) {
          marks.set(id, {
            id,
            projectPath,
            threadId: event.threadId,
            kind: "wait",
            at,
            waitState: "waiting",
          });
          changed = true;
        }
      }
      if (event.type === "interactionResolved") {
        const id = JSON.stringify([projectPath, event.threadId, "wait", event.interactionId]);
        const mark = marks.get(id);
        if (mark?.waitState === "waiting") {
          marks.set(id, { ...mark, waitState: "resolved" });
          changed = true;
        }
      }
      return changed;
    },
    recordUser(mark: Omit<ScoreMark, "threadId">) {
      marks.set(mark.id, { ...mark, threadId: null });
    },
    approve(projectPath: string, threadId: string, interactionId: string) {
      const id = JSON.stringify([projectPath, threadId, "wait", interactionId]);
      const mark = marks.get(id);
      if (mark) marks.set(id, { ...mark, waitState: "approved" });
    },
    prune(at = Date.now()) {
      for (const [id, mark] of marks) {
        if (mark.at < at - SCORE_WINDOW_MS && mark.waitState !== "waiting") marks.delete(id);
      }
      for (const [key, batch] of toolMarks) {
        if (!batch.some((mark) => marks.has(mark.id))) toolMarks.delete(key);
      }
    },
    snapshot(at = Date.now()) {
      this.prune(at);
      return [...marks.values()];
    },
  };
}

export function buildScoreLanes(
  projectPath: string,
  threads: readonly ThreadSummary[],
  marks: readonly ScoreMark[],
  start: number,
  end: number,
): ScoreLane[] {
  const visible = marks.filter(
    (mark) =>
      pathsEqual(mark.projectPath, projectPath) &&
      mark.at <= end &&
      (mark.at >= start || mark.waitState === "waiting"),
  );
  const marksByThread = new Map<string | null, ScoreMark[]>();
  for (const mark of visible.sort((a, b) => a.at - b.at)) {
    const laneMarks = marksByThread.get(mark.threadId) ?? [];
    laneMarks.push(mark);
    marksByThread.set(mark.threadId, laneMarks);
  }
  const lanes: ScoreLane[] = [];
  for (const thread of threads) {
    if (!pathsEqual(thread.projectPath, projectPath) || thread.archived) continue;
    const threadMarks = marksByThread.get(thread.id) ?? [];
    if (!threadMarks.length && thread.status !== "running" && thread.status !== "waiting_input")
      continue;
    const children = new Map<string, ScoreMark[]>();
    const ownMarks: ScoreMark[] = [];
    for (const mark of threadMarks) {
      if (!mark.parentCallId) {
        ownMarks.push(mark);
        continue;
      }
      const childMarks = children.get(mark.parentCallId) ?? [];
      childMarks.push(mark);
      children.set(mark.parentCallId, childMarks);
    }
    lanes.push({
      id: thread.id,
      title: thread.title,
      provider: thread.providerId,
      marks: ownMarks,
      nested: Boolean(thread.parentThreadId),
    });
    let index = 0;
    for (const [callId, childMarks] of children) {
      const shortTitle = `Subagent ${++index}`;
      lanes.push({
        id: JSON.stringify([thread.id, callId]),
        title: `${thread.title} · ${shortTitle}`,
        shortTitle,
        provider: thread.providerId,
        nested: true,
        marks: childMarks,
      });
    }
  }
  lanes.push({ id: "you", title: "You", provider: "you", marks: marksByThread.get(null) ?? [] });
  return lanes;
}

export function scopeScoreLanes(
  lanes: readonly ScoreLane[],
  threads: readonly ThreadSummary[],
  threadId: string | null,
): ScoreLane[] {
  if (!threadId) return [...lanes];
  const children = new Map<string, string[]>();
  for (const thread of threads) {
    if (!thread.parentThreadId) continue;
    const siblings = children.get(thread.parentThreadId) ?? [];
    siblings.push(thread.id);
    children.set(thread.parentThreadId, siblings);
  }

  const included = new Set([threadId]);
  for (const id of included) {
    for (const child of children.get(id) ?? []) included.add(child);
  }
  return lanes.filter(
    (lane) => lane.provider === "you" || included.has(lane.marks[0]?.threadId ?? lane.id),
  );
}

export function capScoreLanes(lanes: readonly ScoreLane[]): ScoreLane[] {
  const marks = lanes.flatMap((lane) => lane.marks);
  if (marks.length <= MAX_SCORE_MARKS) return [...lanes];
  const recentIds = new Set(
    marks
      .sort(
        (a, b) =>
          Number(b.waitState === "waiting") - Number(a.waitState === "waiting") || b.at - a.at,
      )
      .slice(0, MAX_SCORE_MARKS)
      .map((mark) => mark.id),
  );
  return lanes.flatMap((lane) => {
    const recent = lane.marks.filter((mark) => recentIds.has(mark.id));
    return recent.length || !lane.marks.length ? [{ ...lane, marks: recent }] : [];
  });
}
