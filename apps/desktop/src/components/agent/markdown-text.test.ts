import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownText } from "./markdown-text";

describe("agent reply images", () => {
  it.each(["https://", "//"])("waits for a click on %s images", (prefix) => {
    const html = renderToStaticMarkup(
      createElement(MarkdownText, { text: `![Plot](${prefix}images.example/plot.png)` }),
    );

    expect(html).toContain("Load image from images.example");
    expect(html).toContain("Plot");
    expect(html).not.toContain("<img");
    expect(html).toContain('title="https://images.example/plot.png"');
  });

  it("refuses an HTTP image", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownText, { text: "![Plot](http://images.example/plot.png)" }),
    );

    expect(html).toContain("Plot");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<img");
  });

  it("renders a linked image's load button outside its link", () => {
    const html = renderToStaticMarkup(
      createElement(MarkdownText, {
        text: "[![Plot](https://images.example/plot.png)](https://example.com)",
      }),
    );

    expect(html).toMatch(/<button [^>]*>Load image from images.example<\/button>.*<a /);
  });

  it("renders relative images inline", () => {
    const html = renderToStaticMarkup(createElement(MarkdownText, { text: "![Plot](./plot.png)" }));

    expect(html).toContain("<img");
    expect(html).toContain('src="./plot.png"');
  });
});
