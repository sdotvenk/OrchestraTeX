// Only this bundled script runs. Never adopt nodes or attributes from the artifact.
(() => {
  const source = document.getElementById("source");
  const output = document.getElementById("preview");
  const template = document.createElement("template");
  template.innerHTML = source.textContent;
  source.remove();

  const safeTags = new Set([
    "article",
    "aside",
    "b",
    "blockquote",
    "br",
    "caption",
    "code",
    "dd",
    "del",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "figcaption",
    "figure",
    "footer",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "header",
    "hr",
    "i",
    "kbd",
    "li",
    "main",
    "mark",
    "ol",
    "p",
    "pre",
    "s",
    "samp",
    "section",
    "small",
    "span",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "var",
  ]);
  const discard = new Set([
    "iframe",
    "noembed",
    "noframes",
    "noscript",
    "object",
    "script",
    "style",
    "template",
    "title",
  ]);

  // Bound DOM construction even when a small artifact expands into many nodes.
  let remaining = 25_000;
  function appendChildren(input, target, depth) {
    if (depth > 128) return;
    for (let node = input.firstChild; node && remaining > 0; node = node.nextSibling) {
      remaining -= 1;
      if (node.nodeType === Node.TEXT_NODE) {
        target.append(document.createTextNode(node.data));
      } else if (
        node.nodeType === Node.ELEMENT_NODE &&
        node.namespaceURI === "http://www.w3.org/1999/xhtml" &&
        !discard.has(node.localName)
      ) {
        if (safeTags.has(node.localName)) {
          const element = document.createElement(node.localName);
          target.append(element);
          appendChildren(node, element, depth + 1);
        } else {
          appendChildren(node, target, depth + 1);
        }
      }
    }
  }
  appendChildren(template.content, output, 0);
  if (!output.hasChildNodes()) output.textContent = "No static content to preview.";
})();
