export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function attachmentLimitError(
  existingCount: number,
  files: readonly { size: number }[],
): string | null {
  if (existingCount + files.length > MAX_ATTACHMENTS) {
    return "You can attach up to 10 files.";
  }
  if (files.some((file) => file.size > MAX_ATTACHMENT_BYTES)) {
    return "Each attachment must be 20 MB or smaller.";
  }
  return null;
}
