export function hasPackage(source: string, name: string): boolean {
  const preamble = source.split(/\\begin\s*\{document\}/)[0] ?? "";
  return preamble.split("\n").some((line) => {
    const code = line.replace(/(^|[^\\])%.*/, "$1");
    return [
      ...code.matchAll(/\\(?:usepackage|RequirePackage)(?:\s*\[[^\]]*\])?\s*\{([^}]*)\}/g),
    ].some((match) => (match[1] ?? "").split(",").some((item) => item.trim() === name));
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

export function figureSnippet(path: string) {
  return `\\begin{figure}[t]\n  \\centering\n  \\includegraphics[width=\\linewidth]{${path}}\n  \\caption{}\n  \\label{fig:}\n\\end{figure}`;
}
