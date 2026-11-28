// Preserve offsets while masking comments, including escaped percent signs.
export function maskLatexComments(source: string): string {
  let result = "";
  let comment = false;
  let backslashes = 0;
  for (const char of source) {
    if (char === "\n" || char === "\r") {
      comment = false;
      backslashes = 0;
      result += char;
      continue;
    }
    if (char === "%" && backslashes % 2 === 0) comment = true;
    result += comment ? " ".repeat(char.length) : char;
    backslashes = char === "\\" ? backslashes + 1 : 0;
  }
  return result;
}

export function documentStart(source: string): number {
  return /\\begin\s*\{document\}/.exec(maskLatexComments(source))?.index ?? -1;
}

export function hasPackage(source: string, name: string): boolean {
  const code = maskLatexComments(source);
  const start = documentStart(source);
  const preamble = start < 0 ? code : code.slice(0, start);
  return [
    ...preamble.matchAll(/\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g),
  ].some((match) => (match[1] ?? "").split(",").some((item) => item.trim() === name));
}

export function filterFigureFiles(
  images: string[],
  _sourceFiles: string[],
  mainFile?: string | null,
): string[] {
  const mainBase = mainFile
    ?.replace(/\\/g, "/")
    .replace(/\.tex$/i, "")
    .toLowerCase();
  return images.filter((path) => {
    if (!/\.pdf$/i.test(path)) return true;
    const lower = path.toLowerCase();
    const normalized = lower.replace(/\\/g, "/");
    const outputDir = /(?:^|\/)(?:build|out|_build)\//i.test(normalized);
    const isMain = Boolean(
      mainBase &&
        (normalized === `${mainBase.split("/").pop()}.pdf` ||
          normalized === `${mainBase}.pdf` ||
          normalized.endsWith(`/${mainBase.split("/").pop()}.pdf`)),
    );
    return !outputDir && !isMain;
  });
}

export function tableSnippet(rows: number, columns: number, booktabs: boolean) {
  const r = Math.max(1, Math.min(10, Math.floor(rows)));
  const c = Math.max(1, Math.min(10, Math.floor(columns)));
  const rule = booktabs
    ? ["\\toprule", "\\midrule", "\\bottomrule"]
    : ["\\hline", "\\hline", "\\hline"];
  const row = `    ${Array(c).fill("").join(" & ")} \\\\`;
  const before = `\\begin{table}[t]\n  \\centering\n  \\begin{tabular}{${"c".repeat(c)}}\n    ${rule[0]}\n    `;
  const after = `${row.slice(4)}\n    ${rule[1]}\n${Array(Math.max(0, r - 1))
    .fill(row)
    .join(
      "\n",
    )}${r > 1 ? "\n" : ""}    ${rule[2]}\n  \\end{tabular}\n  \\caption{}\n  \\label{tab:}\n\\end{table}`;
  return { before, after };
}

function splitNormalizedSegments(filePath: string): string[] {
  const segments: string[] = [];
  for (const part of filePath.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else {
        segments.push("..");
      }
    } else {
      segments.push(part);
    }
  }
  return segments;
}

export function relativePathFromMain(imagePath: string, mainFilePath?: string | null): string {
  const imageSegments = splitNormalizedSegments(imagePath);
  if (!mainFilePath?.trim()) {
    return imageSegments.join("/");
  }
  const mainSegments = splitNormalizedSegments(mainFilePath);
  if (mainSegments.length <= 1) {
    return imageSegments.join("/");
  }
  const mainDir = mainSegments.slice(0, -1);
  let common = 0;
  while (
    common < mainDir.length &&
    common < imageSegments.length - 1 &&
    mainDir[common] === imageSegments[common]
  ) {
    common += 1;
  }
  const up = Array<string>(mainDir.length - common).fill("..");
  return [...up, ...imageSegments.slice(common)].join("/");
}

export function figureSnippet(path: string, mainFilePath?: string | null) {
  const relativePath = relativePathFromMain(path, mainFilePath);
  return `\\begin{figure}[t]\n  \\centering\n  \\includegraphics[width=\\linewidth]{${relativePath}}\n  \\caption{}\n  \\label{fig:}\n\\end{figure}`;
}
