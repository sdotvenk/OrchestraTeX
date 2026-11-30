import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import type { AgentThread, ProviderStatus, ThreadSummary } from "@/lib/agent/types";
import type { useAgent } from "@/lib/agent/use-agent";
import { DEFAULT_AGENT_SETTINGS } from "@/lib/agent/use-agent-settings";
import { AgentPanel } from "./agent-panel";
import { ChatTurnDiff } from "./chat-turn-diff";

type UseAgentReturn = ReturnType<typeof useAgent>;

const provider: ProviderStatus = {
  id: "claude",
  name: "Claude Code",
  transport: "stream-json",
  installed: true,
  binaryPath: null,
  version: null,
  authenticated: true,
  authError: null,
  loginCommand: "",
  account: null,
  models: [
    {
      id: "sonnet",
      name: "Sonnet",
      isDefault: true,
      supportsEffort: false,
      supportedEffortLevels: [],
      supportsFastMode: false,
    },
  ],
  commands: [],
  rateLimits: null,
  supportsSteer: false,
  supportsFork: false,
  supportsCompact: false,
  supportsQuestions: false,
};

function makeSummary(id: string, parentThreadId?: string | null): ThreadSummary {
  return {
    id,
    projectPath: "/project",
    title: `Thread ${id}`,
    providerId: "claude",
    model: "sonnet",
    interactionMode: "default",
    runtimeMode: "approval-required",
    pinned: false,
    archived: false,
    createdAt: 0,
    updatedAt: 0,
    messageCount: 0,
    status: "idle",
    parentThreadId,
  };
}

function makeAgent(activeThread: AgentThread, threads: ThreadSummary[]): UseAgentReturn {
  return {
    providers: [provider],
    threads,
    activeThread,
    loadingThreadId: undefined,
    activeProviderStatus: provider,
    availableSlashCommands: [],
    queuesByThread: {},
    providerLogs: [],
    loadingProviders: false,
    loadingThreads: false,
    sending: false,
    error: null,
    turnErrors: {},
    clearError: vi.fn(),
    ensureProviders: vi.fn(async () => [provider]),
    refreshProviders: vi.fn(async () => [provider]),
    refreshRateLimits: vi.fn(async () => null),
    refreshThreads: vi.fn(async () => threads),
    rememberThread: vi.fn(),
    delegateMessage: vi.fn(),
    loadThread: vi.fn(async () => activeThread),
    clearActiveThread: vi.fn(),
    createThread: vi.fn(async () => activeThread),
    updateThread: vi.fn(async () => activeThread.summary),
    deleteThread: vi.fn(async () => {}),
    forkThread: vi.fn(async () => activeThread),
    compactThread: vi.fn(async () => {}),
    sendMessage: vi.fn(async () => {}),
    dispatchMessageToThread: vi.fn(async () => {}),
    steerTurn: vi.fn(async () => {}),
    interruptTurn: vi.fn(async () => {}),
    respondInteraction: vi.fn(async () => {}),
    queueMessage: vi.fn(async () => {}),
    changeQueue: vi.fn(),
    runOneShotPrompt: vi.fn(async () => ""),
  };
}

describe("AgentPanel chat mode", () => {
  it("shows Back to parent only when the active thread has a parentThreadId", () => {
    const parent = makeSummary("parent");
    const child = makeSummary("child", "parent");

    const childHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(AgentPanel, {
          chatMode: true,
          lineageThreads: [parent, child],
          onOpenDelegate: vi.fn(),
          onNewThread: vi.fn(),
          mode: "workspace",
          agent: makeAgent({ summary: child, messages: [], tasks: [] }, [parent, child]),
          agentSettings: DEFAULT_AGENT_SETTINGS,
          onUpdateAgentSettings: vi.fn(),
          onSetDefaultModel: vi.fn(),
          onSetDefaultEffort: vi.fn(),
          projectPath: "/project",
          files: [],
          usageOpen: false,
          onUsageOpenChange: vi.fn(),
          onRunTerminalCommand: vi.fn(),
          onOpenAgentSettings: vi.fn(),
        }),
      ),
    );
    expect(childHtml).toContain("Back to parent");
    expect(childHtml).toContain('title="Back to Thread parent"');

    const rootHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(AgentPanel, {
          chatMode: true,
          lineageThreads: [parent, child],
          onOpenDelegate: vi.fn(),
          onNewThread: vi.fn(),
          mode: "workspace",
          agent: makeAgent({ summary: parent, messages: [], tasks: [] }, [parent, child]),
          agentSettings: DEFAULT_AGENT_SETTINGS,
          onUpdateAgentSettings: vi.fn(),
          onSetDefaultModel: vi.fn(),
          onSetDefaultEffort: vi.fn(),
          projectPath: "/project",
          files: [],
          usageOpen: false,
          onUsageOpenChange: vi.fn(),
          onRunTerminalCommand: vi.fn(),
          onOpenAgentSettings: vi.fn(),
        }),
      ),
    );
    expect(rootHtml).not.toContain("Back to parent");
    expect(rootHtml).toContain("Subagents (1)");
    expect(rootHtml).toContain(">Delegate</button>");
  });
});

describe("ChatTurnDiff", () => {
  it("renders a loading state instead of flashing empty checkpoints before initial load", () => {
    const html = renderToStaticMarkup(
      createElement(ChatTurnDiff, {
        thread: { summary: makeSummary("t1"), messages: [], tasks: [] },
        beforeMutation: vi.fn(),
        onFilesChanged: vi.fn(),
      }),
    );
    expect(html).toContain("Loading checkpoints");
    expect(html).not.toContain("No completed turn checkpoints yet");
  });
});
