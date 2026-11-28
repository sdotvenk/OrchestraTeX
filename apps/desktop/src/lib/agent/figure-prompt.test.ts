import { describe, expect, it } from "vitest";
import { addedFigurePaths, buildFigurePrompt } from "./figure-prompt";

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
  it("only returns newly added safe figure assets", () => {
    expect(
      addedFigurePaths([
        { path: "figures/a.png", status: "added" },
        { path: "figures/b.pdf", status: "added" },
        { path: "figures/../secret.png", status: "added" },
        { path: "figures/c.png", status: "modified" },
      ]),
    ).toEqual(["figures/a.png", "figures/b.pdf"]);
  });
});
