import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ProposalPreviewControls } from "./proposal-preview-controls";

describe("proposal preview controls", () => {
  it.each(["current", "proposed"] as const)("marks %s as selected", (view) => {
    const html = renderToStaticMarkup(
      createElement(ProposalPreviewControls, { view, onView: vi.fn(), onClose: vi.fn() }),
    );
    expect(html).toContain(`aria-pressed="${view === "current"}">Current`);
    expect(html).toContain(`aria-pressed="${view === "proposed"}">Proposed`);
    expect(html).toContain("Accept");
    expect(html).toContain("Revise");
    expect(html).toContain("Drop");
  });
});
