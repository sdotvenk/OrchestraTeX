import { describe, expect, it } from "vitest";
import { attachmentLimitError, MAX_ATTACHMENT_BYTES } from "./attachment-limits";

describe("attachment limits", () => {
  it("allows ten files and rejects an eleventh", () => {
    expect(attachmentLimitError(9, [{ size: 1 }])).toBeNull();
    expect(attachmentLimitError(10, [{ size: 1 }])).toMatch(/10 files/);
  });

  it("allows 20 MB and rejects larger files", () => {
    expect(attachmentLimitError(0, [{ size: MAX_ATTACHMENT_BYTES }])).toBeNull();
    expect(attachmentLimitError(0, [{ size: MAX_ATTACHMENT_BYTES + 1 }])).toMatch(/20 MB/);
  });
});
