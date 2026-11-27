import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownText } from "./markdown-text";

describe("agent reply images", () => {
  it.each(["https://", "http://", "//"])("waits for a click on %s images", (prefix) => {
    const html = renderToStaticMarkup(
      createElement(MarkdownText, { text: `![Plot](${prefix}images.example/plot.png)` }),
    );

    expect(html).toContain("Load image from images.example");
    expect(html).toContain("Plot");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("/plot.png");
  });

  it("renders relative images inline", () => {
    const html = renderToStaticMarkup(createElement(MarkdownText, { text: "![Plot](./plot.png)" }));

    expect(html).toContain("<img");
    expect(html).toContain('src="./plot.png"');
  });
});
