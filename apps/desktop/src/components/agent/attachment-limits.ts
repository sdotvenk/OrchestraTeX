import { type AttachmentInput, isAgentProviderId } from "@/lib/agent/types";
import { WORD_MIME } from "@/lib/agent/word-import";

export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;

const attachmentTypes: Readonly<Record<string, string>> = {
  md: "text/markdown",
  markdown: "text/markdown",
  tex: "application/x-tex",
  ltx: "application/x-tex",
  txt: "text/plain",
  pdf: "application/pdf",
  docx: WORD_MIME,
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export function supportsAttachment(provider: string | undefined, mime: string): boolean {
  if (!isAgentProviderId(provider)) return false;
  if (mime === "application/pdf") return provider === "claude";
  return mime === "image/jpg" || Object.values(attachmentTypes).includes(mime);
}

export function attachmentAccept(provider: string): string {
  return Object.entries(attachmentTypes)
    .filter(([, mime]) => supportsAttachment(provider, mime))
    .map(([extension]) => `.${extension}`)
    .join(",");
}

export function attachmentMime(file: { name: string; type: string }): string {
  const extension = file.name.split(".").pop()?.toLowerCase();
  return (extension && attachmentTypes[extension]) || file.type;
}

export function attachmentInputSize(input: AttachmentInput): number {
  const url = input.dataUrl;
  if (!url) return 0;
  const base64Length = url.length - url.indexOf(",") - 1;
  return Math.floor((base64Length * 3) / 4) - (url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0);
}

export function attachmentLimitError(
  existingCount: number,
  files: readonly { size: number; mime?: string }[],
  existingBytes = 0,
): string | null {
  if (existingCount + files.length > MAX_ATTACHMENTS) {
    return "You can attach up to 10 files.";
  }
  if (files.some((file) => file.size > MAX_ATTACHMENT_BYTES)) {
    return "Each attachment must be 20 MB or smaller.";
  }
  if (
    files.some(
      ({ size, mime }) =>
        (mime?.startsWith("text/") || mime === "application/x-tex") && size > MAX_TEXT_BYTES,
    )
  ) {
    return "Markdown, TeX, and plain text files must be 256 KB or smaller.";
  }
  if (files.reduce((bytes, file) => bytes + file.size, existingBytes) > MAX_ATTACHMENT_BYTES) {
    return "Attachments must total 20 MB or less.";
  }
  return null;
}
