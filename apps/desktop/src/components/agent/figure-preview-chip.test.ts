import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentThread } from "@/lib/agent/types";
import { FigurePreviewChip } from "./figure-preview-chip";
import { MessageTimeline } from "./message-timeline";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (filePath: string, protocol = "asset") =>
    `${protocol}://localhost/${encodeURIComponent(filePath)}`,
  invoke: vi.fn(),
}));

describe("FigurePreviewChip", () => {
  it("renders a thumbnail for supported images", () => {
    const html = renderToStaticMarkup(
      createElement(FigurePreviewChip, {
        path: "figures/plot.png",
        figureRoot: "/project",
        showThumbnail: true,
      }),
    );
    expect(html).toContain("<img");
    expect(html).toContain("figures/plot.png");
    expect(html).not.toContain("too large to preview");
  });

  it("loads thumbnails from the thread worktree and offers an in-place preview", () => {
    const html = renderToStaticMarkup(
      createElement(FigurePreviewChip, {
        path: "figures/plot.png",
        figureRoot: "/worktrees/thread",
        showThumbnail: true,
        worktree: true,
      }),
    );
    expect(html).toContain("project-asset://localhost/%2Fworktrees%2Fthread%2Ffigures%2Fplot.png");
    expect(html).toContain('aria-expanded="false"');
  });

  it("renders a filename chip with too large to preview when oversized", () => {
    const html = renderToStaticMarkup(
      createElement(FigurePreviewChip, {
        path: "figures/huge.png",
        figureRoot: "/project",
        showThumbnail: true,
        initialStatus: "too_large",
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("figures/huge.png");
    expect(html).toContain("too large to preview");
  });

  it("renders a filename chip without thumbnail for PDFs", () => {
    const html = renderToStaticMarkup(
      createElement(FigurePreviewChip, {
        path: "figures/diagram.pdf",
        figureRoot: "/project",
        showThumbnail: true,
      }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("figures/diagram.pdf");
  });
});

describe("MessageTimeline user displayText", () => {
  it("renders displayText and displayLabel when present and falls back to parts for stored threads", () => {
    const thread: AgentThread = {
      summary: {
        id: "t1",
        projectPath: "/project",
        title: "Flow diagram",
        providerId: "claude",
        interactionMode: "default",
        runtimeMode: "auto-accept-edits",
        pinned: false,
        archived: false,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 2,
        status: "idle",
      },
      messages: [
        {
          id: "m1",
          role: "user",
          createdAt: 1,
          parts: [
            {
              type: "text",
              id: "p1",
              text: "Create a figure for this paper.\n\nDescription: Flow diagram",
            },
          ],
          changedFiles: [],
          displayText: "Flow diagram",
          displayLabel: "Figure request",
        },
        {
          id: "m2",
          role: "user",
          createdAt: 2,
          parts: [{ type: "text", id: "p2", text: "Legacy stored message" }],
          changedFiles: [],
        },
      ],
      tasks: [],
    };

    const html = renderToStaticMarkup(
      createElement(MessageTimeline, {
        thread,
        projectPath: "/project",
        projectFiles: [],
        onQuickPrompt: vi.fn(),
        onRespondInteraction: vi.fn(async () => {}),
      }),
    );

    expect(html).toContain("Figure request");
    expect(html).toContain("Flow diagram");
    expect(html).not.toContain("Create a figure for this paper.");
    expect(html).toContain("Legacy stored message");
  });
});
