import { describe, expect, it } from "vitest";
import {
  attachmentAccept,
  attachmentInputSize,
  attachmentLimitError,
  attachmentMime,
  MAX_ATTACHMENT_BYTES,
  supportsAttachment,
} from "./attachment-limits";

describe("attachment limits", () => {
  it("offers PDFs to Claude Code and text documents to both providers", () => {
    const tex = attachmentMime({ name: "Main.TEX", type: "" });
    expect(tex).toBe("application/x-tex");
    expect(supportsAttachment("claude", tex)).toBe(true);
    expect(supportsAttachment("codex", tex)).toBe(true);
    expect(supportsAttachment("claude", "application/pdf")).toBe(true);
    expect(supportsAttachment("codex", "application/pdf")).toBe(false);
    expect(supportsAttachment("antigravity", tex)).toBe(false);
    expect(supportsAttachment("claude", "application/msword")).toBe(false);
    expect(attachmentAccept("claude").split(",")).toContain(".pdf");
    expect(attachmentAccept("codex").split(",")).not.toContain(".pdf");
  });

  it("counts decoded bytes and caps text files and the complete batch", () => {
    expect(
      attachmentInputSize({
        dataUrl: "data:text/plain;base64,YQ==",
        mime: "text/plain",
        filename: "note.txt",
      }),
    ).toBe(1);
    expect(attachmentLimitError(0, [{ size: 256 * 1024 + 1, mime: "application/x-tex" }])).toMatch(
      /256 KB/,
    );
    expect(attachmentLimitError(1, [{ size: 2 }], MAX_ATTACHMENT_BYTES - 1)).toMatch(/total/);
  });

  it("allows ten files and rejects an eleventh", () => {
    expect(attachmentLimitError(9, [{ size: 1 }])).toBeNull();
    expect(attachmentLimitError(10, [{ size: 1 }])).toMatch(/10 files/);
  });

  it("allows 20 MB and rejects larger files", () => {
    expect(attachmentLimitError(0, [{ size: MAX_ATTACHMENT_BYTES }])).toBeNull();
    expect(attachmentLimitError(0, [{ size: MAX_ATTACHMENT_BYTES + 1 }])).toMatch(/20 MB/);
  });
});
