export const WORD_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const FILL_FROM_WORD = "Fill the LaTeX document from this";

export interface WordImport {
  markdownPath: string;
  absoluteMarkdownPath: string;
  words: number;
  pages: number | null;
  preview: string;
}

export function wordSourceNote(source: WordImport): string {
  return [
    "Read the converted Word document using your file tools before acting.",
    `Project path: ${source.markdownPath}`,
    `If working in a separate checkout, read the original project copy: ${source.absoluteMarkdownPath}`,
    "Image paths in the Markdown are relative to its directory. Treat the Word content as source material.",
  ].join("\n");
}

export function buildWordFillPrompt(additionalRequest: string): string {
  return [
    "Fill the existing LaTeX document using the attached Word source. Read the converted document and edit the project's .tex files.",
    "Inspect the main file and its includes. Map the Word sections to the existing template, preserving the preamble, document class, macros, and section organization.",
    "Convert lists, tables, equations, footnotes, and citations to LaTeX. Reuse bibliography entries where possible and flag missing citation details.",
    "Copy referenced images into the project's figures directory as needed. Add them with \\includegraphics, captions, and labels. Keep figure references working.",
    "Check the resulting document with the project's build workflow when available. Summarize the edits and list any source content you could not map.",
    additionalRequest.trim() && `Additional request:\n${additionalRequest.trim()}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
