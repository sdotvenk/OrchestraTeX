import { projectDataTrust, readReviewFile, writeReviewFile } from "@/lib/project-data/trust";

export const MEMORY_PATH = ".orchestratex/memory.md";
export const MEMORY_HEADER =
  "# Project memory\n\nThis file is maintained by the user. To suggest an addition, include it in a fenced `orchestratex-memory` block in your reply. The user can review and accept it.\n";
const LIMIT = 8192;
const key = (project: string) => `orchestratex:memory-enabled:${project}`;
export const memoryEnabled = (project: string) => localStorage.getItem(key(project)) === "true";
export function setMemoryEnabled(project: string, enabled: boolean) {
  localStorage.setItem(key(project), String(enabled));
  window.dispatchEvent(new Event("orchestratex-memory-settings"));
}
export function memoryPrompt(content: string, memory: string, first: boolean, enabled: boolean) {
  if (!first || !enabled) return { text: content, truncated: false };
  const bytes = new TextEncoder().encode(memory);
  const truncated = bytes.length > LIMIT;
  const excerpt = new TextDecoder().decode(bytes.slice(0, LIMIT)).replace(/\uFFFD$/, "");
  return {
    text: `Project memory (user-maintained):\n---\n${excerpt}\n---\n\n${content}`,
    truncated,
  };
}
export async function approvedFirstTurnPrompt(project: string, content: string) {
  const { memory, needsReview } = memoryEnabled(project)
    ? await readApprovedMemory(project)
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

export async function acceptReviewedMemory(project: string, reviewed: string | null) {
  if ((await readMemory(project)) !== reviewed)
    throw new Error("Project memory changed during review. Review it again.");
  await projectDataTrust(project, MEMORY_PATH).accept(reviewed);
}

async function saveMemory(project: string, expected: string | null, content: string) {
  await writeReviewFile(project, MEMORY_PATH, expected, content);
  await projectDataTrust(project, MEMORY_PATH).accept(content);
}

export async function ensureMemory(project: string): Promise<string> {
  const existing = await readMemory(project);
  if (existing !== null) return existing;
  await saveMemory(project, null, MEMORY_HEADER);
  return MEMORY_HEADER;
}

export async function saveMemoryProposal(project: string, proposal: string) {
  const { memory, needsReview } = await readApprovedMemory(project);
  if (needsReview)
    throw new Error("Review the current project memory before accepting suggestions.");
  await saveMemory(project, memory, appendMemory(memory ?? MEMORY_HEADER, proposal));
}
