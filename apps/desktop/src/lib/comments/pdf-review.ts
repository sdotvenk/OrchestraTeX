import { getDocument, PDFWorker } from "pdfjs-dist";
import { extractPdfReview } from "./pdf-review-reader";

export async function readPdfReview(data: ArrayBuffer, annotations: boolean, signal: AbortSignal) {
  signal.throwIfAborted();
  const port = new Worker(new URL("pdfjs-dist/build/pdf.worker.mjs?pdf-review", import.meta.url), {
    type: "module",
  });
  let worker: PDFWorker | undefined;
  let cancel: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const failure = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => reject(new Error("This PDF took too long to read.")), 12_000);
      port.addEventListener("error", () => reject(new Error("Could not read this PDF.")), {
        once: true,
      });
      port.addEventListener("message", ({ data }) => {
        if (data?.pdfReviewLimit === true)
          reject(new Error("The PDF exceeds the review parsing limits."));
      });
    });
    const ready = new Promise<void>((resolve) => {
      port.addEventListener("message", ({ data }) => {
        if (data?.pdfReviewReady === true) resolve();
      });
    });
    // The worker must confirm the parser limits before it receives the PDF bytes.
    await Promise.race([ready, failure]);
    worker = PDFWorker.create({ port });
    return await Promise.race([
      extractPdfReview(new Uint8Array(data), getDocument, annotations, { worker }),
      failure,
    ]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    worker?.destroy();
    port.terminate();
  }
}
