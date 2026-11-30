import { describe, expect, it } from "vitest";
import { attachmentAccept, attachmentLimitError } from "@/components/agent/attachment-limits";
import { buildWordFillPrompt, WORD_MIME, wordSourceNote } from "./word-import";

describe("Word attachments", () => {
  it("allows bounded Word files for Claude Code and Codex", () => {
    for (const provider of ["claude", "codex"]) {
      expect(attachmentAccept(provider)).toContain(".docx");
    }
    expect(attachmentAccept("antigravity")).toBe("");
    expect(attachmentLimitError(0, [{ mime: WORD_MIME, size: 1024 * 1024 }])).toBeNull();
    expect(attachmentLimitError(0, [{ mime: WORD_MIME, size: 21 * 1024 * 1024 }])).toBeTruthy();
  });

  it("uses the project and separate checkout paths without injecting document content", () => {
    const source = wordSourceNote({
      markdownPath: ".orchestratex/attachments/source/document.md",
      absoluteMarkdownPath: "/my project/.orchestratex/attachments/source/document.md",
      words: 2,
      pages: null,
      preview: "Private excerpt",
    });
    expect(source).toContain("Project path: .orchestratex/attachments/source/document.md");
    expect(source).toContain("/my project/");
    expect(source).not.toContain("Private excerpt");
  });

  it("requests edits, preserves the template, and includes the user's additional direction", () => {
    const prompt = buildWordFillPrompt("Use the short title.");
    for (const text of [
      "edit the project's .tex files",
      "preamble",
      "bibliography",
      "\\includegraphics",
      "content you could not map",
      "Use the short title.",
    ]) {
      expect(prompt).toContain(text);
    }
    expect(buildWordFillPrompt(" ")).not.toContain("Additional request");
  });
});
