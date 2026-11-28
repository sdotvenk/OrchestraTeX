import { describe, expect, it } from "vitest";
import { latexCommands, latexEnvironments } from "./latex-completions";

describe("LaTeX completions", () => {
  it("ranks common commands ahead of obscure ones and keeps names unique", () => {
    const rank = (name: string) =>
      latexCommands.find((command) => command.label === name)?.rank ?? Infinity;
    expect(rank("cite")).toBeLessThan(rank("columnbreak"));
    expect(rank("caption")).toBeLessThan(rank("cmidrule"));
    expect(new Set(latexCommands.map((command) => command.label)).size).toBe(latexCommands.length);
    expect(latexCommands.length).toBeGreaterThan(300);
  });
  it("provides linked environment placeholders and a curated environment list", () => {
    expect(latexCommands.find((command) => command.label === "begin")?.insertText).toContain(
      `\${1:environment}`,
    );
    expect(latexEnvironments).toContain("equation");
  });
});

it("uses valid commands, two color arguments, and starred environments", () => {
  expect(latexCommands.find((command) => command.label === "toprule")).toBeDefined();
  expect(latexCommands.find((command) => command.label === "itemize")).toBeUndefined();
  expect(latexCommands.find((command) => command.label === "textcolor")?.insertText).toBe(
    `textcolor{\${1:color}}{\${2:text}}`,
  );
  expect(latexEnvironments).toContain("align*");
});
