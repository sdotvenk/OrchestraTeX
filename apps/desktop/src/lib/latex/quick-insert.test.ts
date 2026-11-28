import { describe, expect, it } from "vitest";
import {
  documentStart,
  figureSnippet,
  filterFigureFiles,
  hasPackage,
  relativePathFromMain,
  tableSnippet,
} from "./quick-insert";

describe("quick insert", () => {
  it("builds a table of the requested dimensions with the appropriate rules", () => {
    const plain = tableSnippet(2, 3, false);
    expect(plain.before).toContain("{ccc}");
    expect(plain.before + plain.after).toContain("\\hline");
    expect((plain.before + plain.after).match(/ & /g)).toHaveLength(4);
    expect(tableSnippet(1, 1, true).before + tableSnippet(1, 1, true).after).toContain(
      "\\bottomrule",
    );
  });
  it("builds a figure using the selected project path relative to the main file directory", () => {
    expect(figureSnippet("figures/plot.png")).toContain(
      "\\includegraphics[width=\\linewidth]{figures/plot.png}",
    );
    expect(figureSnippet("plot.pdf")).toContain("\\label{fig:}");
    expect(figureSnippet("figures/plot.png", "main.tex")).toContain(
      "\\includegraphics[width=\\linewidth]{figures/plot.png}",
    );
    expect(figureSnippet("figures/plot.png", "paper/main.tex")).toContain(
      "\\includegraphics[width=\\linewidth]{../figures/plot.png}",
    );
    expect(figureSnippet("paper/figures/plot.png", "paper/main.tex")).toContain(
      "\\includegraphics[width=\\linewidth]{figures/plot.png}",
    );
    expect(figureSnippet("a\\assets\\plot.png", "a\\b\\main.tex")).toContain(
      "\\includegraphics[width=\\linewidth]{../assets/plot.png}",
    );
  });
  it("computes relative image paths with forward slashes across nested directories", () => {
    expect(relativePathFromMain("figures/plot.png", null)).toBe("figures/plot.png");
    expect(relativePathFromMain("figures/plot.png", "main.tex")).toBe("figures/plot.png");
    expect(relativePathFromMain("./figures/plot.png", "./main.tex")).toBe("figures/plot.png");
    expect(relativePathFromMain("figures/plot.png", "paper/main.tex")).toBe("../figures/plot.png");
    expect(relativePathFromMain("plot.png", "a/b/main.tex")).toBe("../../plot.png");
    expect(relativePathFromMain("paper/plot.png", "paper/main.tex")).toBe("plot.png");
    expect(relativePathFromMain("paper\\sub\\plot.png", "paper\\other\\main.tex")).toBe(
      "../sub/plot.png",
    );
  });
  it("checks package declarations in the uncommented preamble", () => {
    expect(
      hasPackage(
        "% \\usepackage{graphicx}\n\\usepackage[foo]{booktabs, graphicx}\n\\begin{document}",
        "graphicx",
      ),
    ).toBe(true);
    expect(
      hasPackage("% \\usepackage{graphicx}\n\\begin{document}\n\\usepackage{graphicx}", "graphicx"),
    ).toBe(false);
  });
});

it("ignores commented document markers and respects escaped percent signs", () => {
  expect(
    hasPackage("% \\begin{document}\n\\usepackage{graphicx}\n\\begin{document}", "graphicx"),
  ).toBe(true);
  expect(hasPackage("\\% literal \\usepackage{graphicx}\n\\begin{document}", "graphicx")).toBe(
    true,
  );
  expect(hasPackage("\\\\% \\usepackage{graphicx}\n\\begin{document}", "graphicx")).toBe(false);
});

it("finds the real document marker and filters compiled PDFs", () => {
  const source = "% \\begin{document}\n\\begin{document}";
  expect(documentStart(source)).toBe(source.lastIndexOf("\\begin"));
  const unicode = "% 😀 note\n\\documentclass{article}\n\\begin{document}";
  expect(documentStart(unicode)).toBe(unicode.indexOf("\\begin"));
  expect(
    filterFigureFiles(
      ["main.pdf", "fig.pdf", "plot.pdf", "photo.png"],
      ["main.tex", "fig.synctex.gz"],
      "main.tex",
    ),
  ).toEqual(["fig.pdf", "plot.pdf", "photo.png"]);
});

it("filters build outputs while retaining standalone PDFs with source files", () => {
  expect(
    filterFigureFiles(
      ["main.pdf", "nested/main.pdf", "build/a.pdf", "x/out/b.pdf", "_build/c.pdf", "fig/plot.pdf"],
      ["fig/plot.tex"],
      "paper/main.tex",
    ),
  ).toEqual(["fig/plot.pdf"]);
});
