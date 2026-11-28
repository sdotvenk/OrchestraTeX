import { describe, expect, it } from "vitest";
import { figureSnippet, hasPackage, tableSnippet } from "./quick-insert";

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
  it("builds a figure using the selected project path", () => {
    expect(figureSnippet("figures/plot.png")).toContain(
      "\\includegraphics[width=\\linewidth]{figures/plot.png}",
    );
    expect(figureSnippet("plot.pdf")).toContain("\\label{fig:}");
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
