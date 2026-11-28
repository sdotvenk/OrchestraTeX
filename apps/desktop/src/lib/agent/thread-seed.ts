import type { AgentMessage } from "./types";

/** Carry only the latest exchange through the selected message, with bounded text. */
export function buildThreadSeed(messages: AgentMessage[], throughId: string): string {
  const end = messages.findIndex((message) => message.id === throughId);
  if (end < 0) return "";
  const selected = messages.slice(0, end + 1);
  const text = (role: string) => {
    const message = selected.findLast((item) => item.role === role);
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
