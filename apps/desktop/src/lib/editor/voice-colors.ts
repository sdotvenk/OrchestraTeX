import type { AgentProviderId } from "@/lib/agent/types";

/** CSS token names shared by voice indicators across the workspace. */
export const VOICE_COLORS: Record<
  AgentProviderId | "you",
  { ink: string; tint: string; text: string }
> = {
  claude: {
    ink: "var(--voice-claude-ink)",
    tint: "var(--voice-claude-tint)",
    text: "var(--voice-claude-text)",
  },
  codex: {
    ink: "var(--voice-codex-ink)",
    tint: "var(--voice-codex-tint)",
    text: "var(--voice-codex-text)",
  },
  grok: {
    ink: "var(--voice-grok-ink)",
    tint: "var(--voice-grok-tint)",
    text: "var(--voice-grok-text)",
  },
  opencode: {
    ink: "var(--voice-opencode-ink)",
    tint: "var(--voice-opencode-tint)",
    text: "var(--voice-opencode-text)",
  },
  you: {
    ink: "var(--voice-you-ink)",
    tint: "var(--voice-you-tint)",
    text: "var(--voice-you-ink)",
  },
};
