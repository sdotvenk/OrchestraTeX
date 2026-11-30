import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { CommentRegistry, parseComments, reconcileDispatchComments, serializeComments } from ".";
import { syntheticReviewPdf } from "./pdf-review-fixture";
import { matchingBuilds, preparePdfComments, reviewPoints } from "./pdf-review-import";
import { extractPdfReview } from "./pdf-review-reader";

const source = "\\section{Methods}\nCanopy air temperature was recorded at each site.\n";
const file = "main.tex";

describe("PDF review import", () => {
  it("matches annotated copies to their build, checks source locations and keeps replies", async () => {
    const original = await extractPdfReview(syntheticReviewPdf(), getDocument, false);
    const pdf = await extractPdfReview(syntheticReviewPdf({ annotated: true }), getDocument, true);
    const unrelated = await extractPdfReview(
      syntheticReviewPdf({ text: "Background temperature" }),
      getDocument,
      false,
    );
    const build = { ...original, id: "build", main: file, createdAt: 1 };
    expect(pdf.bytesHash).not.toBe(original.bytesHash);
    expect(
      matchingBuilds(pdf, [{ ...unrelated, id: "other", main: file, createdAt: 0 }, build]),
    ).toEqual([build]);
    expect(pdf.notes.map(({ subtype }) => subtype)).toEqual([
      "Highlight",
      "Text",
      "Text",
      "Underline",
      "StrikeOut",
      "FreeText",
    ]);
    const points = reviewPoints(pdf.notes);
    expect(points[0]).toEqual({ page: 1, x: 135, y: 86 });
    const inputs = new Map([[file, source]]);
    const result = await preparePdfComments(pdf, inputs, file, {
      sources: { [file]: source },
      locations: points.map(() => ({ file, line: 2 })),
    });
    expect(result.skipped).toBe(0);
    const [highlight, sticky, underline, strikeout, freeText] = result.comments;
    expect(highlight).toMatchObject({
      author: "Avery",
      anchorText: "Canopy air temperature",
      importedPdf: { page: 1, needsPlacement: false },
    });
    expect(sticky).toMatchObject({
      author: "Robin",
      importedPdf: { page: 1, needsPlacement: true },
      replies: [{ author: "Morgan", body: "I will check the field log." }],
    });
    expect(underline?.importedPdf?.needsPlacement).toBe(false);
    expect(strikeout?.importedPdf?.needsPlacement).toBe(false);
    expect(freeText?.importedPdf?.needsPlacement).toBe(true);
  });

  it("flags repeated text and conflicting SyncTeX results, and imports idempotently", async () => {
    const pdf = await extractPdfReview(syntheticReviewPdf({ annotated: true }), getDocument, true);
    const inputs = new Map([
      [file, source],
      ["other.tex", source],
    ]);
    const fallback = await preparePdfComments(pdf, inputs, file);
    expect(fallback.comments.every((comment) => comment.importedPdf?.needsPlacement)).toBe(true);
    const repeatedAcrossFiles = await preparePdfComments(
      pdf,
      new Map([
        [file, source],
        ["other.tex", source + source],
      ]),
      file,
    );
    expect(
      repeatedAcrossFiles.comments.every((comment) => comment.importedPdf?.needsPlacement),
    ).toBe(true);
    const textOnly = await preparePdfComments(pdf, new Map([[file, source]]), file);
    expect(
      textOnly.comments.filter((comment) => !comment.importedPdf?.needsPlacement),
    ).toHaveLength(3);
    const prepared = await preparePdfComments(pdf, new Map([[file, source + source]]), file, {
      locations: reviewPoints(pdf.notes).map(() => ({ file, line: 1 })),
      sources: { [file]: source },
    });
    expect(prepared.comments.every((comment) => comment.importedPdf?.needsPlacement)).toBe(true);
    let raw: string | null = null;
    const registry = new CommentRegistry({
      read: async () => raw,
      save: async (_, value) => {
        raw = value;
      },
    });
    await registry.load();
    expect(await registry.importPdf(prepared.comments)).toEqual({
      matched: 0,
      unplaced: 5,
      skipped: 0,
    });
    expect(await registry.importPdf(fallback.comments)).toEqual({
      matched: 0,
      unplaced: 0,
      skipped: 5,
    });
    expect(reconcileDispatchComments(registry.list(), registry.list())).toEqual([]);
    const note = registry.list()[0];
    if (!note) throw new Error("Expected an imported note");
    await registry.placePdf(note.id, file, source, {
      startLine: 2,
      startCol: 1,
      endLine: 2,
      endCol: 23,
    });
    expect(reconcileDispatchComments([note], registry.list())).toHaveLength(1);
    const invalid = registry.list().map((comment) => ({ ...comment, file: "../outside.tex" }));
    expect(() => parseComments(serializeComments(invalid))).toThrow("Invalid comments registry");
    expect(() =>
      parseComments(
        serializeComments(
          registry.list().map((comment) => ({
            ...comment,
            importedPdf: { page: 1, needsPlacement: false, quote: "", quads: [[1, 2]] },
          })),
        ),
      ),
    ).toThrow("Invalid comments registry");
  });

  it("rejects malformed and oversized input", async () => {
    await expect(
      extractPdfReview(new TextEncoder().encode("%PDF-1.7\nInvalid"), getDocument, true),
    ).rejects.toThrow();
    await expect(
      extractPdfReview(new Uint8Array(20 * 1024 * 1024 + 1), getDocument, true),
    ).rejects.toThrow("up to 20 MB");
    await expect(
      extractPdfReview(syntheticReviewPdf({ pages: 301 }), getDocument, true),
    ).rejects.toThrow("up to 300 pages");
  });
});
