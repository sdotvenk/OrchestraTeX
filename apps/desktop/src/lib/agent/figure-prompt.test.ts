import { describe, expect, it } from "vitest";
import { buildFigurePrompt, changedFigurePaths } from "./figure-prompt";

describe("figure requests", () => {
  it("includes the selected location and inline figure conventions", () => {
    const prompt = buildFigurePrompt({
      description: "A flow diagram",
      kind: "tikz",
      selection: { label: "main.tex:4", snippet: "Text" },
    });
    expect(prompt).toContain("TikZ/pgfplots");
    expect(prompt).toContain("main.tex:4");
    expect(prompt).toContain("\\caption");
    expect(prompt).toContain("\\label");
  });
  it("requests generated files and handles an unknown cursor", () => {
    const prompt = buildFigurePrompt({
      description: "A plot",
      kind: "script",
      activeFile: "main.tex",
    });
    expect(prompt).toContain("figures/");
    expect(prompt).toContain("\\includegraphics");
    expect(prompt).toContain("exact cursor position is unavailable");
  });
  it("returns added and modified safe figure assets and excludes deleted or unsafe paths", () => {
    expect(
      changedFigurePaths([
        { path: "figures/a.png", status: "added" },
        { path: "figures/b.pdf", status: "added" },
        { path: "figures/../secret.png", status: "added" },
        { path: "figures/c.png", status: "modified" },
        { path: "figures/d.png", status: "deleted" },
        { path: "other/e.png", status: "modified" },
      ]),
    ).toEqual(["figures/a.png", "figures/b.pdf", "figures/c.png"]);
  });
});
