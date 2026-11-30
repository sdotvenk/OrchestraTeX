import type { AgentMessage, AgentProviderId, AttachmentInput } from "./types";

/** Carry only the latest exchange through the selected message, with bounded text. */
export function buildThreadSeed(messages: AgentMessage[], throughId: string): string {
  const end = messages.findIndex((message) => message.id === throughId);
  if (end < 0) return "";
  const selected = messages.slice(0, end + 1);
  const text = (role: string) => {
    const message = selected.findLast((item) => item.role === role);
    const display = message?.displayText?.trim();
    if (display) return display.slice(0, 1200);
    return message?.parts
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n")
      .slice(0, 1200)
      .trim();
  };
  const user = text("user");
  const assistant = text("assistant");
  return [
    "Context from a previous thread:",
    user && `Last user message: ${user}`,
    assistant && `Last assistant reply: ${assistant}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Ask the source provider for a concise handoff, retaining the local excerpt on failure. */
export async function summarizeThreadSeed(
  messages: AgentMessage[],
  throughId: string,
  summarize: (prompt: string) => Promise<string>,
  timeoutMs = 20_000,
): Promise<string> {
  const fallback = buildThreadSeed(messages, throughId);
  const end = messages.findIndex((message) => message.id === throughId);
  if (end < 0) return fallback;
  const transcript = messages
    .slice(0, end + 1)
    .map((message) => {
      const text = message.parts
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      return `${message.role}: ${text}`;
    })
    .join("\n\n")
    .slice(-24000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      summarize(
        `Summarize this conversation in 5–10 concise lines for a new thread. Include goals, decisions and open work.\n\n${transcript}`,
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Summary timed out")), timeoutMs);
      }),
    ]);
    return result.trim() ? `Context from a previous thread:\n\n${result.trim()}` : fallback;
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ThreadHandoff {
  providerId: AgentProviderId;
  attachments: { id: string; input: AttachmentInput }[];
  summarize: () => Promise<string>;
}

/** Offer snapshots from user messages through the chosen point in the conversation. */
export function threadHandoffAttachments(messages: AgentMessage[], throughId: string) {
  const end = messages.findIndex((message) => message.id === throughId);
  if (end < 0) return [];
  return messages.slice(0, end + 1).flatMap((message) => {
    if (message.role !== "user") return [];
    return message.parts.flatMap((part) => {
      if (part.type !== "image" && part.type !== "document") return [];
      if (!part.url.startsWith(`data:${part.mime};base64,`)) return [];
      return [
        {
          id: `${message.id}:${part.id}`,
          input: { filename: part.filename || "Image", mime: part.mime, dataUrl: part.url },
        },
      ];
    });
  });
}

export function selectedHandoffAttachments(
  candidates: ThreadHandoff["attachments"],
  selected: ReadonlySet<string>,
) {
  return candidates.filter(({ id }) => selected.has(id)).map(({ input }) => input);
}
