export type FigureKind = "tikz" | "script";

export function buildFigurePrompt(options: {
  description: string;
  kind: FigureKind;
  activeFile?: string | null;
  selection?: { label: string; snippet?: string } | null;
}): string {
  // TODO: Pass the editor cursor location when it is available to the chat composer.
  const location = options.selection
    ? `Use the selected location ${options.selection.label}${options.selection.snippet ? ` (selection follows):\n\`\`\`latex\n${options.selection.snippet}\n\`\`\`` : "."}`
    : options.activeFile
      ? `Use the current editor location in ${options.activeFile}; if the exact cursor position is unavailable, choose a suitable location in that file and say where.`
      : "Choose a suitable insertion location in the paper and say where.";
  return [
    "Create a figure for this paper.",
    `Description: ${options.description.trim()}`,
    options.kind === "tikz"
      ? "Kind: inline TikZ/pgfplots. Add any required packages or libraries following the project's conventions."
      : "Kind: script-generated graphic (for example matplotlib). Save the script and its PDF or PNG output under figures/, using available tools; do not assume Python or TeX packages are installed.",
    "Inspect the project first and follow its existing figure conventions, including the figures/ directory, graphicx usage, labels and captions. Reuse existing conventions and avoid unnecessary dependencies.",
    `${location}\nInsert a complete LaTeX figure environment there with an appropriate \\caption and unique \\label. For a generated file, reference it with \\includegraphics. Report the files created and any limitations.`,
  ].join("\n\n");
}

export function changedFigurePaths(files: { path: string; status: string }[]): string[] {
  return files
    .filter(
      ({ path, status }) =>
        (status === "added" || status === "modified") &&
        /^figures\/[^\\]+\.(?:png|jpe?g|gif|webp|pdf)$/i.test(path) &&
        path.split("/").every((segment) => segment !== "." && segment !== ".." && segment !== ""),
    )
    .map(({ path }) => path);
}
