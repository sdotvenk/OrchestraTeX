import { invoke } from "@tauri-apps/api/core";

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
const fullPath = (project: string, path: string) => `${project.replace(/[\\/]+$/, "")}/${path}`;
function missing(error: unknown) {
  return /os error 2|No such file|not found/i.test(String(error));
}
export async function readMemory(project: string): Promise<string | null> {
  try {
    return await invoke<string>("read_file", { path: fullPath(project, MEMORY_PATH) });
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
export async function ensureMemory(project: string): Promise<string> {
  const existing = await readMemory(project);
  if (existing !== null) return existing;
  try {
    await invoke("create_directory", { path: fullPath(project, ".orchestratex") });
  } catch (error) {
    if (!String(error).includes("already exists")) throw error;
  }
  // create_file refuses to overwrite a file created concurrently.
  try {
    await invoke("create_file", { path: fullPath(project, MEMORY_PATH), encoding: "utf-8" });
  } catch (error) {
    const raced = await readMemory(project);
    if (raced !== null) return raced;
    throw error;
  }
  await invoke("write_file", {
    path: fullPath(project, MEMORY_PATH),
    content: MEMORY_HEADER,
    expectedContent: "",
  });
  return MEMORY_HEADER;
}
export async function saveMemoryProposal(project: string, proposal: string) {
  const current = await ensureMemory(project);
  await invoke("write_file", {
    path: fullPath(project, MEMORY_PATH),
    content: appendMemory(current, proposal),
    expectedContent: current,
  });
}
