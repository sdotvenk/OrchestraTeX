import { createAnchor, isCommentSource, type ReviewComment } from ".";
import { digest, normalizeQuote, type PdfNote, type PdfReview } from "./pdf-review-reader";

export type BuildSummary = { id: string; main: string; createdAt: number };
export type BuildMatch = BuildSummary & Pick<PdfReview, "bytesHash" | "fingerprint" | "hasText">;
type Location = { file: string; line: number };
export type ReviewMapping = { locations: (Location | null)[]; sources: Record<string, string> };

export function matchingBuilds(pdf: PdfReview, builds: BuildMatch[]): BuildMatch[] {
  const exact = builds.filter((build) => build.bytesHash === pdf.bytesHash);
  if (exact.length > 0) return exact;
  return pdf.hasText ? builds.filter((build) => build.fingerprint === pdf.fingerprint) : [];
}

function findQuote(quote: string, text: string) {
  return text.matchAll(
    new RegExp(
      quote
        .split(" ")
        .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("\\s+"),
      "gu",
    ),
  );
}
function anchorInSource(quote: string, text: string, lines?: number[]) {
  if (quote.length < 4) return null;
  const matches = findQuote(quote, text);
  const match = matches.next().value;
  if (!match || !matches.next().done) return null;
  const position = (offset: number) => {
    const prefix = text.slice(0, offset);
    return { line: prefix.split("\n").length, col: offset - prefix.lastIndexOf("\n") };
  };
  const start = position(match.index);
  const end = position(match.index + match[0].length);
  if (lines?.some((line) => line < start.line || line > end.line) || match[0].length > 16384) {
    return null;
  }
  const range = { startLine: start.line, startCol: start.col, endLine: end.line, endCol: end.col };
  return { range, ...createAnchor(text, range) };
}

export function reviewPoints(notes: PdfNote[]) {
  // Require SyncTeX agreement at the center of each selected line.
  return notes.flatMap((note) => (note.parent ? [] : note.points.slice(0, 8)));
}

export async function preparePdfComments(
  pdf: PdfReview,
  sources: ReadonlyMap<string, string>,
  main: string,
  mapping?: ReviewMapping,
) {
  const now = new Date().toISOString();
  const notes = new Map(pdf.notes.map((note) => [note.id, note]));
  const replyLists = new Map<string, PdfNote[]>();
  let skipped = pdf.skipped;
  for (const reply of pdf.notes) {
    if (!reply.parent) continue;
    let parent = notes.get(reply.parent);
    const seen = new Set([reply.id]);
    while (parent?.parent && !seen.has(parent.id)) {
      seen.add(parent.id);
      parent = notes.get(parent.parent);
    }
    if (!parent || parent.parent) {
      skipped++;
      continue;
    }
    const list = replyLists.get(parent.id) ?? [];
    if (list.length >= 50) {
      skipped++;
      continue;
    }
    list.push(reply);
    replyLists.set(parent.id, list);
  }

  const comments: ReviewComment[] = [];
  let pointIndex = 0;
  const repeated = new Map<string, number>();
  for (const note of pdf.notes) {
    if (note.parent) continue;
    const count = Math.min(note.points.length, 8);
    const hits = mapping?.locations.slice(pointIndex, pointIndex + count) ?? [];
    pointIndex += count;
    const quote = normalizeQuote(note.quote);
    const first = hits[0];
    let file = isCommentSource(main) ? main : "main.tex";
    let anchor: ReturnType<typeof anchorInSource> = null;
    if (
      mapping &&
      first &&
      count === note.points.length &&
      hits.length === count &&
      isCommentSource(first.file) &&
      hits.every((hit) => hit?.file === first.file)
    ) {
      file = first.file;
      const checkpoint = mapping.sources[file];
      const current = sources.get(file);
      if (checkpoint !== undefined && current !== undefined) {
        const original = anchorInSource(
          quote,
          checkpoint,
          hits.flatMap((hit) => (hit ? [hit.line] : [])),
        );
        if (original) {
          anchor = checkpoint === current ? original : anchorInSource(quote, current);
        }
      }
    } else if (!mapping && quote.length >= 12) {
      const candidates = Array.from(sources).flatMap(([path, source]) => {
        if (!isCommentSource(path) || findQuote(quote, source).next().done) return [];
        return [{ path, result: anchorInSource(quote, source) }];
      });
      if (candidates.length === 1 && candidates[0]) {
        file = candidates[0].path;
        anchor = candidates[0].result;
      }
    }

    const signature = await digest(
      JSON.stringify([
        pdf.fingerprint,
        note.page,
        note.quads,
        note.subtype,
        note.author,
        note.body,
        note.quote,
      ]),
    );
    const ordinal = repeated.get(signature) ?? 0;
    repeated.set(signature, ordinal + 1);
    const id = `pdf-${signature}-${ordinal}`;
    comments.push({
      id,
      file,
      ...(anchor ?? {
        range: { startLine: 1, startCol: 1, endLine: 1, endCol: 1 },
        anchorText: "",
        contextBefore: "",
        contextAfter: "",
      }),
      body: note.body || quote,
      author: note.author,
      createdAt: now,
      updatedAt: now,
      status: "open",
      importedPdf: { page: note.page, quads: note.quads, quote, needsPlacement: !anchor },
      replies: (replyLists.get(note.id) ?? []).map((reply, index) => ({
        id: `${id}-reply-${index}`,
        body: reply.body || reply.quote,
        author: reply.author,
        createdAt: now,
      })),
    });
  }
  return { comments, skipped };
}
