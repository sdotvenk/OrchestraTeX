import type { getDocument, PDFPageProxy, PDFWorker } from "pdfjs-dist";

const PDF_LIMIT = 20 * 1024 * 1024;
const PAGE_LIMIT = 300;
const ANNOTATION_LIMIT = 150;
const TEXT_LIMIT = 1_000_000;
const markup = new Set(["Highlight", "Underline", "StrikeOut", "Squiggly"]);
const supported = new Set([...markup, "Text", "FreeText"]);

export type PdfPoint = { page: number; x: number; y: number };
type Box = [number, number, number, number];
export type PdfNote = {
  id: string;
  parent?: string;
  page: number;
  quads: number[][];
  points: PdfPoint[];
  quote: string;
  author: string;
  body: string;
  subtype: string;
};

export type PdfReview = {
  bytesHash: string;
  fingerprint: string;
  hasText: boolean;
  notes: PdfNote[];
  skipped: number;
};

type Annotation = {
  id?: string;
  subtype?: string;
  inReplyTo?: string;
  replyType?: string;
  rect?: number[];
  quadPoints?: Float32Array | number[];
  titleObj?: { str?: string };
  contentsObj?: { str?: string };
  overlaidText?: string;
};

export async function digest(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function normalizeQuote(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function boundingBox(points: number[]): Box {
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

function geometry(annotation: Annotation): number[][] {
  const points = annotation.quadPoints;
  if (points && points.length >= 8 && points.length <= 8 * 64 && points.length % 8 === 0) {
    const values = Array.from(points);
    if (values.every((n) => Number.isFinite(n) && Math.abs(n) <= 100_000)) {
      return Array.from({ length: values.length / 8 }, (_, index) =>
        values.slice(index * 8, index * 8 + 8),
      );
    }
  }
  const rect = annotation.rect;
  if (rect?.length !== 4 || !rect.every((n) => Number.isFinite(n) && Math.abs(n) <= 100_000)) {
    return [];
  }
  const [left = 0, bottom = 0, right = 0, top = 0] = rect;
  return [[left, top, right, top, left, bottom, right, bottom]];
}

type Glyph = { text: string; x: number; y: number; height: number };

function quoteForBoxes(quads: number[][], glyphs: Glyph[]): string {
  const selected = new Set<Glyph>();
  for (const quad of quads) {
    const [left, bottom, right, top] = boundingBox(quad);
    for (const glyph of glyphs) {
      if (
        glyph.x >= left &&
        glyph.x <= right &&
        glyph.y + glyph.height * 0.5 >= bottom &&
        glyph.y + glyph.height * 0.2 <= top
      ) {
        selected.add(glyph);
      }
    }
  }
  let quote = "";
  let previous: Glyph | undefined;
  for (const glyph of selected) {
    if (previous && Math.abs(previous.y - glyph.y) > Math.max(2, glyph.height * 0.6)) quote += " ";
    quote += glyph.text;
    previous = glyph;
  }
  return normalizeQuote(quote).slice(0, 2048);
}

async function readPageText(page: PDFPageProxy, remaining: number): Promise<Glyph[]> {
  const reader = page.streamTextContent().getReader();
  const glyphs: Glyph[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return glyphs;
      for (const item of value.items) {
        if (!("str" in item) || typeof item.str !== "string") continue;
        size += item.str.length + 1;
        if (size > remaining) throw new Error("The PDF contains too much text to review.");
        const [, , , , x = 0, y = 0] = item.transform;
        const line: string = item.str;
        const chars = Array.from(line);
        const step = item.width / chars.length;
        for (const [index, text] of chars.entries()) {
          glyphs.push({ text, x: x + (index + 0.5) * step, y, height: item.height });
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

type PdfReader = typeof getDocument;

/** Extract plain text and geometry only. No rendering, scripting, links or attachments. */
export async function extractPdfReview(
  data: Uint8Array<ArrayBuffer>,
  read: PdfReader,
  annotations: boolean,
  options?: { worker: PDFWorker },
): Promise<PdfReview> {
  if (
    data.byteLength > PDF_LIMIT ||
    !new TextDecoder().decode(data.subarray(0, 1024)).includes("%PDF-")
  ) {
    throw new Error("Choose a valid PDF up to 20 MB.");
  }
  const bytesHash = await digest(data);
  const task = read({
    ...options,
    data,
    isEvalSupported: false,
    useWasm: false,
    useWorkerFetch: false,
    disableFontFace: true,
    stopAtErrors: true,
    enableXfa: false,
    maxImageSize: 1,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages < 1 || doc.numPages > PAGE_LIMIT) {
      throw new Error("Choose a PDF with up to 300 pages.");
    }
    const signatures: string[] = [];
    const notes: PdfNote[] = [];
    let skipped = 0;
    let remaining = TEXT_LIMIT;
    let hasText = false;
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const glyphs = await readPageText(page, Math.min(remaining, 25_000));
      remaining -= glyphs.length;
      const visible = glyphs.filter(({ text }) => text.trim());
      hasText ||= visible.length > 0;
      signatures.push(
        await digest(
          JSON.stringify([
            page.view,
            page.rotate,
            page.userUnit,
            visible.map(({ text, x, y, height }) => [
              text.normalize("NFKC"),
              Math.round(x),
              Math.round(y),
              Math.round(height),
            ]),
          ]),
        ),
      );
      if (annotations) {
        const records: Annotation[] = await page.getAnnotations({ intent: "any" });
        if (records.length > 2000) throw new Error("The PDF has too many notes on one page.");
        const viewport = page.getViewport({ scale: 1, rotation: 0 });
        for (const record of records) {
          const { subtype = "", id = "" } = record;
          if (!supported.has(subtype)) {
            if (!["Popup", "Link", "Widget"].includes(subtype)) skipped++;
            continue;
          }
          if (notes.length === ANNOTATION_LIMIT) {
            skipped++;
            continue;
          }
          const quads = geometry(record);
          const quote = markup.has(subtype)
            ? normalizeQuote(record.overlaidText || quoteForBoxes(quads, glyphs)).slice(0, 2048)
            : "";
          const body = record.contentsObj?.str?.trim().slice(0, 4096) ?? "";
          if ((!body && !quote) || record.replyType === "Group") {
            skipped++;
            continue;
          }
          const points =
            page.userUnit === 1 && page.view[0] === 0 && page.view[1] === 0
              ? quads.map((quad) => {
                  const [left, bottom, right, top] = boundingBox(quad);
                  const [x = 0, y = 0] = viewport.convertToViewportPoint(
                    (left + right) / 2,
                    (bottom + top) / 2,
                  );
                  return { page: pageNumber, x, y };
                })
              : [];
          notes.push({
            id,
            parent: record.inReplyTo ?? undefined,
            page: pageNumber,
            quads,
            points,
            quote,
            author: record.titleObj?.str?.trim().slice(0, 256) || "Unknown reviewer",
            body,
            subtype,
          });
        }
      }
      page.cleanup();
    }
    return { bytesHash, fingerprint: await digest(signatures.join("")), hasText, notes, skipped };
  } finally {
    await task.destroy();
  }
}
