// PDF.js does not expose limits for decoded streams or cross-reference tables.
// Apply these checks only to the import worker. Fail the build if the pinned
// parser changes its entry points so a dependency update can't drop the limits.
module.exports = function limitReviewWorker(source) {
  const replace = (search, replacement) => {
    if (source.split(search).length !== 2) {
      throw new Error(`Update PDF review parser limits for the installed PDF.js: ${search}`);
    }
    source = source.replace(search, replacement);
  };

  replace(
    "class DecodeStream extends BaseStream {",
    `const reviewObjectLimit = 100_000;
let reviewTokens = 0;
let reviewDecodedBytes = 0;
function reviewLimit() {
  self.postMessage({ pdfReviewLimit: true });
  throw new Error("PDF review parsing limit exceeded");
}
self.postMessage({ pdfReviewReady: true });
class DecodeStream extends BaseStream {`,
  );
  replace(
    "    this._rawMinBufferLength = maybeMinBufferLength || 0;",
    `    if (maybeMinBufferLength > 32 * 1024 * 1024) reviewLimit();
    this._rawMinBufferLength = maybeMinBufferLength || 0;`,
  );
  replace(
    "    const buffer2 = new Uint8Array(size);",
    `    reviewDecodedBytes += size;
    if (size > 32 * 1024 * 1024 || reviewDecodedBytes > 128 * 1024 * 1024) reviewLimit();
    const buffer2 = new Uint8Array(size);`,
  );
  replace(
    "    this.buf1 = this.lexer.getObj();",
    `    if (++reviewTokens > 2_000_000) reviewLimit();
    this.buf1 = this.lexer.getObj();`,
  );
  replace(
    "    const buf1 = this.buf1;",
    `    if (++reviewTokens > 2_000_000) reviewLimit();
    const buf1 = this.buf1;`,
  );
  replace(
    "      for (let i = tableState.entryNum; i < count; i++) {",
    `      if (first < 0 || count < 0 || first + count > reviewObjectLimit) reviewLimit();
      for (let i = tableState.entryNum; i < count; i++) {`,
  );
  replace(
    "      for (let i = streamState.entryNum; i < n; ++i) {",
    `      if (first < 0 || n < 0 || first + n > reviewObjectLimit ||
          [typeFieldWidth, offsetFieldWidth, generationFieldWidth].some(width => width < 0 || width > 8)) reviewLimit();
      for (let i = streamState.entryNum; i < n; ++i) {`,
  );
  replace(
    "        if (!this.entries[num]) {",
    `        if (num < 0 || num >= reviewObjectLimit) reviewLimit();
        if (!this.entries[num]) {`,
  );
  replace(
    "    const nums = new Array(n);",
    `    if (n < 0 || n > reviewObjectLimit) reviewLimit();
    const nums = new Array(n);`,
  );
  replace(
    "      for (const annotationRef of annots) {",
    `      if (annots.length > 1000) reviewLimit();
      for (const annotationRef of annots) {
        const subtype = this.xref.fetchIfRef(annotationRef)?.get?.("Subtype")?.name;
        if (!["Highlight", "Underline", "StrikeOut", "Squiggly", "Text", "FreeText", "Popup"].includes(subtype)) {
          if (!["Link", "Widget"].includes(subtype)) {
            annotationPromises.push({ data: { subtype: "Unsupported" } });
          }
          continue;
        }`,
  );
  return source;
};
