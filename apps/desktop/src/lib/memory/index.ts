import { projectDataTrust, readReviewFile, writeReviewFile } from "@/lib/project-data/trust";

export const INSTRUCTIONS_PATH = ".orchestratex/instructions.md";
export const MEMORY_PATH = ".orchestratex/memory.md";
export const MEMORY_HEADER =
  "# Project memory\n\nThis file is maintained by the user. To suggest an addition, include it in a fenced `orchestratex-memory` block in your reply. The user can review and accept it.\n";
const LIMIT = 8192;
const key = (project: string) => `orchestratex:memory-enabled:${project}`;
export const memoryEnabled = (project: string) => localStorage.getItem(key(project)) === "true";
export function setMemoryEnabled(project: string, enabled: boolean) {
  localStorage.setItem(key(project), String(enabled));
}
function contextExcerpt(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes.slice(0, LIMIT)).replace(/\uFFFD$/, "");
}
export function memoryPrompt(content: string, memory: string, first: boolean, enabled: boolean) {
  if (!first || !enabled) return { text: content, truncated: false };
  const bytes = new TextEncoder().encode(memory);
  const truncated = bytes.length > LIMIT;
  const excerpt = contextExcerpt(bytes);
  return {
    text: `Project memory (user-maintained):\n---\n${excerpt}\n---\n\n${content}`,
    truncated,
  };
}
export async function approvedFirstTurnPrompt(project: string, content: string) {
  const { memory, needsReview } = memoryEnabled(project)
    ? await readApprovedMemory(project).catch(() => ({ memory: null, needsReview: true }))
    : { memory: null, needsReview: false };
  const result =
    memory === null
      ? { text: content, truncated: false }
      : memoryPrompt(content, memory, true, true);
  return { ...result, needsReview };
}

export type MemorySegment = { type: "text" | "proposal"; text: string; offset: number };
export function parseMemoryProposals(text: string): MemorySegment[] {
  const segments: MemorySegment[] = [];
  const regex = /^```orchestratex-memory[ \t]*\r?\n([\s\S]*?)^```[ \t]*(?:\r?\n|$)/gm;
  let previous = 0;
  for (const match of text.matchAll(regex)) {
    const start = match.index;
    if (start > previous)
      segments.push({ type: "text", text: text.slice(previous, start), offset: previous });
    segments.push({ type: "proposal", text: (match[1] ?? "").trim(), offset: start });
    previous = start + match[0].length;
  }
  if (previous < text.length)
    segments.push({ type: "text", text: text.slice(previous), offset: previous });
  return segments;
}
export function appendMemory(current: string, proposal: string, date = new Date()): string {
  const body = proposal.trim().replace(/\r?\n/g, "\n  ");
  return `${current.trimEnd()}\n\n- ${date.toISOString().slice(0, 10)}: ${body}\n`;
}
export function readMemory(project: string): Promise<string | null> {
  return readReviewFile(project, MEMORY_PATH);
}

export async function readApprovedMemory(project: string) {
  const memory = await readMemory(project);
  return (await projectDataTrust(project, MEMORY_PATH).matches(memory))
    ? { memory, needsReview: false }
    : { memory: null, needsReview: true };
}

type ContextPath = typeof MEMORY_PATH | typeof INSTRUCTIONS_PATH;

const snapshotKey = (project: string, path: ContextPath) =>
  `orchestratex:context-snapshot:${JSON.stringify([project, path])}`;

function rememberSnapshot(project: string, path: ContextPath, content: string | null) {
  try {
    const key = snapshotKey(project, path);
    if (content === null) localStorage.removeItem(key);
    else localStorage.setItem(key, content);
  } catch {
    // A full browser store must not interfere with approval.
  }
}

export async function readContextFile(project: string, path: ContextPath) {
  const current = await readReviewFile(project, path);
  const trust = projectDataTrust(project, path);
  if (await trust.matches(current)) {
    rememberSnapshot(project, path, current);
    return { current, previous: current, needsReview: false };
  }
  const snapshot = localStorage.getItem(snapshotKey(project, path));
  const previous = (await trust.matches(snapshot)) ? snapshot : null;
  return { current, previous, needsReview: true };
}

export async function acceptContextFile(
  project: string,
  path: ContextPath,
  reviewed: string | null,
) {
  if ((await readReviewFile(project, path)) !== reviewed)
    throw new Error("This file changed. Check the latest version.");
  await projectDataTrust(project, path).accept(reviewed);
  rememberSnapshot(project, path, reviewed);
}

export function acceptReviewedMemory(project: string, reviewed: string | null) {
  return acceptContextFile(project, MEMORY_PATH, reviewed);
}

export async function saveContextFile(
  project: string,
  path: ContextPath,
  expected: string | null,
  content: string,
) {
  await writeReviewFile(project, path, expected, content);
  await projectDataTrust(project, path).accept(content);
  rememberSnapshot(project, path, content);
}

export async function discardContextChanges(
  project: string,
  path: ContextPath,
  reviewed: string | null,
) {
  const { current, previous } = await readContextFile(project, path);
  if (current !== reviewed) throw new Error("This file changed. Check the latest version.");
  await saveContextFile(project, path, reviewed, previous ?? "");
}

export async function projectInstructionsPrompt(project: string, content: string) {
  try {
    const instructions = await readReviewFile(project, INSTRUCTIONS_PATH);
    if (
      instructions?.trim() &&
      (await projectDataTrust(project, INSTRUCTIONS_PATH).matches(instructions))
    ) {
      const bytes = new TextEncoder().encode(instructions);
      const excerpt = contextExcerpt(bytes);
      return `Project instructions (user-maintained):\n---\n${excerpt}\n---\n\n${content}`;
    }
  } catch {
    // Unavailable context should not prevent sending the message.
  }
  return content;
}

export async function saveMemoryProposal(project: string, proposal: string) {
  const { memory, needsReview } = await readApprovedMemory(project);
  if (needsReview)
    throw new Error("Review the current project memory before accepting suggestions.");
  await saveContextFile(
    project,
    MEMORY_PATH,
    memory,
    appendMemory(memory ?? MEMORY_HEADER, proposal),
  );
}
