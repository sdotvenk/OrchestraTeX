import { describe, expect, it } from "vitest";
import {
  extractLatexProse,
  extractPlainProse,
  mapCheckRangeToSource,
  SpellcheckTokenizerCache,
} from "./spellcheck-tokenizer";

function findMappedWord(
  source: string,
  word: string,
  options?: Parameters<typeof extractLatexProse>[1],
) {
  const payload = extractLatexProse(source, options);
  const idx = payload.text.indexOf(word);
  if (idx === -1) return null;
  return mapCheckRangeToSource(payload, idx, idx + word.length);
}

describe("extractLatexProse", () => {
  it("extracts prose inside formatting commands and maps exact source ranges", () => {
    const source = "The \\textbf{quik} brown \\emph{foxx} jumps.";
    const payload = extractLatexProse(source);

    expect(payload.text).toContain("quik");
    expect(payload.text).toContain("foxx");
    expect(payload.text).not.toContain("textbf");
    expect(payload.text).not.toContain("emph");

    const quikRange = findMappedWord(source, "quik");
    expect(quikRange).not.toBeNull();
    expect(source.slice(quikRange?.start, quikRange?.end)).toBe("quik");

    const foxxRange = findMappedWord(source, "foxx");
    expect(foxxRange).not.toBeNull();
    expect(source.slice(foxxRange?.start, foxxRange?.end)).toBe("foxx");
  });

  it("skips non-prose commands and their arguments", () => {
    const source = [
      "See Figure~\\ref{fig:badspeling} and \\eqref{eq:wrng}",
      "as shown in \\cite[p.~4]{knuth1984xyz} and \\citep{smith2020abc}.",
      "\\label{sec:unspelled}",
      "\\includegraphics[width=0.8\\textwidth]{figs/myfig_wrng.pdf}",
      "\\input{sections/chaptre}",
      "\\url{https://example.com/wrngpath} and \\texttt{my_ident_wrng}.",
      "Actual mispelling here.",
    ].join("\n");

    const payload = extractLatexProse(source);
    expect(payload.text).not.toContain("badspeling");
    expect(payload.text).not.toContain("wrng");
    expect(payload.text).not.toContain("knuth");
    expect(payload.text).not.toContain("smith");
    expect(payload.text).not.toContain("unspelled");
    expect(payload.text).not.toContain("textwidth");
    expect(payload.text).not.toContain("chaptre");
    expect(payload.text).not.toContain("my_ident");
    expect(payload.text).toContain("mispelling");

    const mapped = findMappedWord(source, "mispelling");
    expect(mapped).not.toBeNull();
    expect(source.slice(mapped?.start, mapped?.end)).toBe("mispelling");
  });

  it("skips the first argument of \\href and \\textcolor while checking the prose argument", () => {
    const source =
      "Visit \\href{https://exampl.org/badslug}{our websit} in \\textcolor{darkblu}{brigt text}.";
    const payload = extractLatexProse(source);

    expect(payload.text).not.toContain("badslug");
    expect(payload.text).not.toContain("darkblu");
    expect(payload.text).toContain("websit");
    expect(payload.text).toContain("brigt");

    const mapped = findMappedWord(source, "websit");
    expect(source.slice(mapped?.start, mapped?.end)).toBe("websit");
  });

  it("skips inline math, display math, and math environments", () => {
    const source = [
      "Inline $x_{\\text{badmath}} + \\alpha$ and \\(y_{wrng}\\) end.",
      "Display $$a + b_{mispelled}$$ and \\[c_{badone} = d\\].",
      "\\begin{equation}",
      "  f(x) = \\mathrm{badvar}",
      "\\end{equation}",
      "\\begin{align*}",
      "  g(x) &= \\operatorname{wrngop}(x)",
      "\\end{align*}",
      "Prose after math has a typo: wrngword.",
    ].join("\n");

    const payload = extractLatexProse(source);
    expect(payload.text).not.toContain("badmath");
    expect(payload.text).not.toContain("wrng)");
    expect(payload.text).not.toContain("mispelled");
    expect(payload.text).not.toContain("badone");
    expect(payload.text).not.toContain("badvar");
    expect(payload.text).not.toContain("wrngop");
    expect(payload.text).toContain("wrngword");

    const mapped = findMappedWord(source, "wrngword");
    expect(source.slice(mapped?.start, mapped?.end)).toBe("wrngword");
  });

  it("handles escaped percent and dollar signs without swallowing prose", () => {
    const source = "A 50\\% discount costs \\$10 for this mispelling. % coment ignored";
    const payload = extractLatexProse(source);

    expect(payload.text).toContain("discount");
    expect(payload.text).toContain("mispelling");
    expect(payload.text).not.toContain("coment");

    const mapped = findMappedWord(source, "mispelling");
    expect(source.slice(mapped?.start, mapped?.end)).toBe("mispelling");
  });

  it("recovers from an unclosed inline $ at a paragraph break", () => {
    const source = "Typing $x + y\n\nNext paragraph has a mispelling.";
    const payload = extractLatexProse(source);
    expect(payload.text).toContain("mispelling");
  });

  it("skips comments, verbatim environments, tikzpicture, and \\verb", () => {
    const source = [
      "% A comment with badspeling",
      "Use \\verb|wrng_inline| and \\lstinline[language=C]{badcode} carefully.",
      "\\begin{verbatim}",
      "raw badverb text",
      "\\end{verbatim}",
      "\\begin{lstlisting}",
      "let badlisting = 1;",
      "\\end{lstlisting}",
      "\\begin{tikzpicture}",
      "\\node {badtikz};",
      "\\end{tikzpicture}",
      "Real prose wrnghere.",
    ].join("\n");

    const payload = extractLatexProse(source);
    expect(payload.text).not.toContain("badspeling");
    expect(payload.text).not.toContain("wrng_inline");
    expect(payload.text).not.toContain("badcode");
    expect(payload.text).not.toContain("badverb");
    expect(payload.text).not.toContain("badlisting");
    expect(payload.text).not.toContain("badtikz");
    expect(payload.text).toContain("wrnghere");
  });

  it("skips environment names and layout specs while keeping captions and tabular prose", () => {
    const source = [
      "\\begin{figure}[htbp]",
      "\\centering",
      "\\caption{A figre caption with a mispelling.}",
      "\\end{figure}",
      "\\begin{tabular}{lcc}",
      "Header & Value \\\\",
      "Row & wrngcell \\\\",
      "\\end{tabular}",
    ].join("\n");

    const payload = extractLatexProse(source);
    expect(payload.text).not.toContain("htbp");
    expect(payload.text).not.toContain("lcc");
    expect(payload.text).not.toContain("figure");
    expect(payload.text).not.toContain("tabular");
    expect(payload.text).toContain("figre");
    expect(payload.text).toContain("mispelling");
    expect(payload.text).toContain("wrngcell");
  });

  it("skips preamble macros except title/subtitle/thanks", () => {
    const source = [
      "\\documentclass[11pt]{article}",
      "\\usepackage[utf8]{inputenc}",
      "\\newcommand{\\mycmd}{badmacrotext}",
      "\\definecolor{myclr}{RGB}{10,20,30}",
      "\\title{A Study of Mispelled Titles}",
      "\\author{J. Doee}",
      "\\begin{document}",
      "Body text with wrngword.",
      "\\end{document}",
    ].join("\n");

    const payload = extractLatexProse(source);
    expect(payload.text).not.toContain("inputenc");
    expect(payload.text).not.toContain("badmacrotext");
    expect(payload.text).not.toContain("myclr");
    expect(payload.text).not.toContain("Doee");
    expect(payload.text).toContain("Mispelled");
    expect(payload.text).toContain("wrngword");

    const titleRange = findMappedWord(source, "Mispelled");
    expect(source.slice(titleRange?.start, titleRange?.end)).toBe("Mispelled");
    const bodyRange = findMappedWord(source, "wrngword");
    expect(source.slice(bodyRange?.start, bodyRange?.end)).toBe("wrngword");
  });

  it("maps LaTeX accent macros to single tokens and skips discretionary hyphens without splitting", () => {
    const source =
      "We visited a caf\\'e with Schr\\\"odinger and Erd\\H{o}s for algo\\-rithms and a mispelling.";
    const payload = extractLatexProse(source);

    expect(payload.text).toContain("café");
    expect(payload.text).toContain("Schrödinger");
    expect(payload.text).toContain("Erdős");
    expect(payload.text).not.toContain("odinger");
    expect(payload.text).not.toContain("algo");
    expect(payload.text).not.toContain("rithms");
    expect(payload.text).toContain("mispelling");
  });

  it("keeps brace-wrapped accents as single tokens and maps ranges back accurately", () => {
    const source =
      'Compare Schr{\\"o}dinger, Erd{\\H o}s, Fran{\\c c}ois, Poincar{\\\'e}, {\\"U}ber, and Schr{\\"o}dingr.';
    const payload = extractLatexProse(source);

    expect(payload.text).toContain("Schrödinger");
    expect(payload.text).toContain("Erdős");
    expect(payload.text).toContain("François");
    expect(payload.text).toContain("Poincaré");
    expect(payload.text).toContain("Über");
    expect(payload.text).toContain("Schrödingr");
    expect(payload.text).not.toContain("Schr dinger");
    expect(payload.text).not.toContain("Erd s");
    expect(payload.text).not.toContain("Fran ois");

    const typoRange = findMappedWord(source, "Schrödingr");
    expect(typoRange).not.toBeNull();
    expect(source.slice(typoRange?.start, typoRange?.end)).toBe('Schr{\\"o}dingr');
  });

  it("treats % as literal inside URL-like arguments and stops unclosed group skips at blank lines", () => {
    const urlSource = [
      "\\url{http://x.org/a%20b}",
      "Prose after wrng",
      "\\href{http://x.org/a%20b}{click wrnghref}",
      "\\nolinkurl{http://x.org/c%20d}",
      "\\path{/tmp/a%20b}",
      "Final wrngpath",
    ].join("\n");
    const urlPayload = extractLatexProse(urlSource);

    expect(urlPayload.text).not.toContain("http");
    expect(urlPayload.text).toContain("Prose after wrng");
    expect(urlPayload.text).toContain("click wrnghref");
    expect(urlPayload.text).toContain("Final wrngpath");
    const wrngRange = findMappedWord(urlSource, "wrng");
    expect(urlSource.slice(wrngRange?.start, wrngRange?.end)).toBe("wrng");

    const strayBraceSource = "See \\ref{unclosed\n\nProse after straywrng.";
    const strayPayload = extractLatexProse(strayBraceSource);
    expect(strayPayload.text).toContain("Prose after straywrng.");
    const strayRange = findMappedWord(strayBraceSource, "straywrng");
    expect(strayBraceSource.slice(strayRange?.start, strayRange?.end)).toBe("straywrng");
  });

  it("handles extended non-prose commands, glued command groups, and email addresses", () => {
    const source = [
      "\\bibitem[Knu84]{knuth_badkey} Real wrngbib entry.",
      "Citations \\cites[p.~1]{badkeyone}{badkeytwo}, \\Cite{badkeythree}, \\Citep{badkeyfour},",
      "\\citeyearpar{badkeyfive}, \\citenum{badkeysix}, \\Parencite{badkeyseven}, \\Autocites[a]{badkeyeight}[b]{badkeynine}.",
      "Code \\mintinline{python}{bad_mint_one} and \\mintinline[fontsize=\\small]{c++}|bad_mint_two|.",
      "Acronym \\newacronym{badacrkey}{BADACR}{Mispelled Expansion} and \\newglossaryentry{badgloss}{name={badterm},description={badglossdesc}}.",
      "Links \\hyperlink{badanchor}{clik here} and \\hypertarget{badtarget}{targett text}.",
      "\\lstdefinestyle{badstyle}{basicstyle=\\ttfamily,keywordstyle=\\color{blu}}",
      "\\setmainfont[Ligatures=TeX]{BadFontName}",
      "\\setsansfont{BadSans}",
      "\\setmonofont{BadMono}",
      "\\newfontfamily{\\myfont}{BadCustomFont}",
      "\\def\\mybadmacro#1#2{baddefbody}",
      "\\newcommand\\myshortcmd{badshortbody}",
      "\\renewcommand\\arraystretch{badredef}",
      "Two \\textit{cat}s and un\\textbf{believ}able \\emph{dog}'s \\textit{catt}s.",
      "Contact alice.smith+tag@univ-1.edu or bob@cs.ox.ac.uk. Final wrngword.",
    ].join("\n");

    const payload = extractLatexProse(source);

    for (const skipped of [
      "Knu84",
      "knuth_badkey",
      "badkey",
      "bad_mint",
      "badacrkey",
      "BADACR",
      "badgloss",
      "badterm",
      "badglossdesc",
      "badanchor",
      "badtarget",
      "badstyle",
      "blu",
      "BadFontName",
      "BadSans",
      "BadMono",
      "BadCustomFont",
      "baddefbody",
      "badshortbody",
      "badredef",
      "alice",
      "univ",
      "bob",
    ]) {
      expect(payload.text).not.toContain(skipped);
    }

    expect(payload.text).toContain("Real wrngbib entry.");
    expect(payload.text).toContain("Mispelled Expansion");
    expect(payload.text).toContain("clik here");
    expect(payload.text).toContain("targett text");
    expect(payload.text).toContain("Two cats and unbelievable dog's catts.");
    expect(payload.text).toContain("Final wrngword.");

    const expansionRange = findMappedWord(source, "Mispelled");
    expect(source.slice(expansionRange?.start, expansionRange?.end)).toBe("Mispelled");
    const linkRange = findMappedWord(source, "clik");
    expect(source.slice(linkRange?.start, linkRange?.end)).toBe("clik");
    const finalRange = findMappedWord(source, "wrngword");
    expect(source.slice(finalRange?.start, finalRange?.end)).toBe("wrngword");
  });

  it("preserves UTF-16 offsets with emoji and accented Unicode characters", () => {
    const source = "🚀 Café résumé and a mispelling here.";
    const mapped = findMappedWord(source, "mispelling");
    expect(mapped).not.toBeNull();
    expect(source.slice(mapped?.start, mapped?.end)).toBe("mispelling");
  });

  it("respects startOffset/endOffset while preserving earlier multi-line math state", () => {
    const prefix = "\\begin{align}\n  a &= badmath1 \\\\\n";
    const visibleInsideMath = "  b &= badmath2 \\\\\n\\end{align}\n";
    const visibleProse = "Visible wrngword here.\n";
    const suffix = "Later unseen typo.\n";
    const source = prefix + visibleInsideMath + visibleProse + suffix;

    const startOffset = prefix.length;
    const endOffset = prefix.length + visibleInsideMath.length + visibleProse.length;
    const payload = extractLatexProse(source, { startOffset, endOffset });

    expect(payload.text).not.toContain("badmath1");
    expect(payload.text).not.toContain("badmath2");
    expect(payload.text).not.toContain("unseen");
    expect(payload.text).toContain("wrngword");

    const mapped = findMappedWord(source, "wrngword", { startOffset, endOffset });
    expect(source.slice(mapped?.start, mapped?.end)).toBe("wrngword");
  });

  it("caps extracted output at maxChars without splitting words", () => {
    const source = "alpha beta gamma delta epsilon";
    const payload = extractLatexProse(source, { maxChars: 12 });
    expect(payload.text.length).toBeLessThanOrEqual(12);
    expect(payload.text).toBe("alpha beta ");
  });
});

describe("extractPlainProse", () => {
  it("skips fenced code blocks, inline code, URLs, and emails", () => {
    const source = [
      "Check `badinline` and https://example.com/wrngurl or bob.bad@example.org now.",
      "```ts",
      "const badcode = 1;",
      "```",
      "Real mispelling here.",
    ].join("\n");

    const payload = extractPlainProse(source);
    expect(payload.text).not.toContain("badinline");
    expect(payload.text).not.toContain("wrngurl");
    expect(payload.text).not.toContain("bob");
    expect(payload.text).not.toContain("badcode");
    expect(payload.text).toContain("mispelling");

    const idx = payload.text.indexOf("mispelling");
    const mapped = mapCheckRangeToSource(payload, idx, idx + "mispelling".length);
    expect(source.slice(mapped?.start, mapped?.end)).toBe("mispelling");
  });
});

function buildLineOffsets(text: string): number[] {
  const offsets = [0];
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break;
    offsets.push(nl + 1);
    pos = nl + 1;
  }
  return offsets;
}

function makeLargeLatexDoc(bodyLines: number): string {
  const lines: string[] = [
    "\\documentclass{article}",
    "\\usepackage{amsmath}",
    "\\title{A Large Mispelled Document}",
    "\\begin{document}",
  ];
  for (let i = 1; i <= bodyLines; i++) {
    if (i % 50 === 0) {
      lines.push("\\begin{align}");
      lines.push(`  x_${i} &= \\mathrm{badmath}_${i} \\\\`);
      lines.push("\\end{align}");
    } else if (i % 35 === 0) {
      lines.push(`% comment badcmt_${i}`);
    } else if (i % 25 === 0) {
      lines.push(`Inline math $a_${i} + \\text{skipmath}$ and \\textbf{wrngbold_${i}} at caf\\'e.`);
    } else {
      lines.push(`Line ${i} has regular prose and a typo wrngline${i} with \\cite{ref_${i}}.`);
    }
  }
  lines.push("\\end{document}");
  return lines.join("\n");
}

describe("SpellcheckTokenizerCache", () => {
  it("produces identical LaTeX output with and without checkpoints and resumes near viewport", () => {
    const source = makeLargeLatexDoc(900);
    const lineOffsets = buildLineOffsets(source);
    const cache = new SpellcheckTokenizerCache();

    // Jump directly to a deep viewport to populate checkpoints along the way.
    const deepStart = lineOffsets[760] ?? 0;
    const deepEnd = lineOffsets[840] ?? source.length;
    const firstCached = extractLatexProse(source, {
      startOffset: deepStart,
      endOffset: deepEnd,
      cache,
      version: 1,
    });
    const firstUncached = extractLatexProse(source, {
      startOffset: deepStart,
      endOffset: deepEnd,
    });
    expect(firstCached).toEqual(firstUncached);

    const checkpoints = cache.getCheckpoints();
    expect(checkpoints.length).toBeGreaterThanOrEqual(3);
    expect(checkpoints.every((cp) => cp.version === 1)).toBe(true);
    for (let i = 1; i < checkpoints.length; i++) {
      const prev = checkpoints[i - 1];
      const curr = checkpoints[i];
      expect(curr && prev ? curr.line - prev.line : 0).toBeGreaterThanOrEqual(200);
    }

    // Subsequent viewport checks at various positions must resume from a checkpoint <= startOffset
    // and match uncached output identically.
    for (const startLine of [250, 450, 650, 810]) {
      const startOffset = lineOffsets[startLine] ?? 0;
      const endOffset =
        lineOffsets[Math.min(startLine + 80, lineOffsets.length - 1)] ?? source.length;

      const cached = extractLatexProse(source, {
        startOffset,
        endOffset,
        cache,
        version: 1,
      });
      const uncached = extractLatexProse(source, {
        startOffset,
        endOffset,
      });

      expect(cached).toEqual(uncached);
      const resume = cache.getLastResumeInfo();
      expect(resume.offset).toBeGreaterThan(0);
      expect(resume.offset).toBeLessThanOrEqual(startOffset);
      expect(resume.line).toBeLessThanOrEqual(startLine + 1);
    }
  });

  it("invalidates checkpoints from the first edited line onward when an edit occurs above", () => {
    const sourceV1 = makeLargeLatexDoc(900);
    const linesV1 = sourceV1.split("\n");
    const lineOffsetsV1 = buildLineOffsets(sourceV1);
    const cache = new SpellcheckTokenizerCache();

    // Populate checkpoints up to line ~800 at version 1.
    extractLatexProse(sourceV1, {
      startOffset: lineOffsetsV1[780] ?? 0,
      endOffset: lineOffsetsV1[860] ?? sourceV1.length,
      cache,
      version: 1,
    });
    const beforeLines = cache.getCheckpoints().map((cp) => cp.line);
    expect(beforeLines.some((line) => line < 350)).toBe(true);
    expect(beforeLines.some((line) => line >= 350)).toBe(true);

    // Edit at line 350: inject a multi-line align block and extra lines, shifting offsets
    // and changing parser state for all lines below 350.
    const editLine = 350;
    const linesV2 = [...linesV1];
    linesV2.splice(
      editLine - 1,
      1,
      "\\begin{align}",
      "  inserted &= badmath_edit \\\\",
      "  extra &= stillmath \\\\",
      "\\end{align}",
      "After edit wrngafteredit.",
    );
    const sourceV2 = linesV2.join("\n");
    const lineOffsetsV2 = buildLineOffsets(sourceV2);

    cache.invalidateFromLine(editLine, 2);
    const survivingAfterInvalidation = cache.getCheckpoints();
    expect(survivingAfterInvalidation.length).toBeGreaterThan(0);
    expect(survivingAfterInvalidation.every((cp) => cp.line < editLine)).toBe(true);
    expect(survivingAfterInvalidation.every((cp) => cp.version === 2)).toBe(true);

    // Check right at the edited region and further below.
    for (const startLine of [348, 520, 790]) {
      const startOffset = lineOffsetsV2[startLine] ?? 0;
      const endOffset =
        lineOffsetsV2[Math.min(startLine + 80, lineOffsetsV2.length - 1)] ?? sourceV2.length;

      const cached = extractLatexProse(sourceV2, {
        startOffset,
        endOffset,
        cache,
        version: 2,
      });
      const uncached = extractLatexProse(sourceV2, {
        startOffset,
        endOffset,
      });

      expect(cached).toEqual(uncached);
    }

    // Now simulate an edit that leaves an unclosed `$$` above the checkpoint/viewport.
    const linesV3 = [...linesV2];
    linesV3[348] = "$$ unclosed_display_math";
    const sourceV3 = linesV3.join("\n");
    const lineOffsetsV3 = buildLineOffsets(sourceV3);

    const v3Cached = extractLatexProse(sourceV3, {
      startOffset: lineOffsetsV3[700] ?? 0,
      endOffset: lineOffsetsV3[780] ?? sourceV3.length,
      cache,
      version: 3,
      firstEditedLine: 349,
    });
    const v3Uncached = extractLatexProse(sourceV3, {
      startOffset: lineOffsetsV3[700] ?? 0,
      endOffset: lineOffsetsV3[780] ?? sourceV3.length,
    });
    expect(v3Cached).toEqual(v3Uncached);
    expect(v3Cached.text).toBe("");
  });

  it("handles edits introducing \\begin{document} and unannounced version jumps safely", () => {
    const chapterLines = Array.from(
      { length: 700 },
      (_, idx) => `Chapter line ${idx + 1} with wrngch${idx + 1}.`,
    );
    const v1 = chapterLines.join("\n");
    const offsetsV1 = buildLineOffsets(v1);
    const cache = new SpellcheckTokenizerCache();

    const p1 = extractLatexProse(v1, {
      startOffset: offsetsV1[600] ?? 0,
      endOffset: offsetsV1[650] ?? v1.length,
      cache,
      version: 1,
    });
    expect(p1).toEqual(
      extractLatexProse(v1, {
        startOffset: offsetsV1[600] ?? 0,
        endOffset: offsetsV1[650] ?? v1.length,
      }),
    );

    // Edit at line 500 adds `\begin{document}`, making lines 1..499 preamble.
    const v2Lines = [...chapterLines];
    v2Lines[499] = "\\begin{document}";
    const v2 = v2Lines.join("\n");
    const offsetsV2 = buildLineOffsets(v2);

    const p2Cached = extractLatexProse(v2, {
      startOffset: offsetsV2[100] ?? 0,
      endOffset: offsetsV2[160] ?? v2.length,
      cache,
      version: 2,
      firstEditedLine: 500,
    });
    const p2Uncached = extractLatexProse(v2, {
      startOffset: offsetsV2[100] ?? 0,
      endOffset: offsetsV2[160] ?? v2.length,
    });
    expect(p2Cached).toEqual(p2Uncached);
    expect(p2Cached.text).toBe("");

    // Version jump without `firstEditedLine` or `invalidateFromLine` must clear defensively.
    const v3 = v1.replace("wrngch1", "replaced_word_longer");
    const offsetsV3 = buildLineOffsets(v3);
    const p3Cached = extractLatexProse(v3, {
      startOffset: offsetsV3[600] ?? 0,
      endOffset: offsetsV3[650] ?? v3.length,
      cache,
      version: 99,
    });
    const p3Uncached = extractLatexProse(v3, {
      startOffset: offsetsV3[600] ?? 0,
      endOffset: offsetsV3[650] ?? v3.length,
    });
    expect(p3Cached).toEqual(p3Uncached);
  });

  it("caches and invalidates Markdown fenced-code checkpoints identically to uncached scans", () => {
    const mdLines: string[] = [];
    for (let i = 1; i <= 750; i++) {
      if (i === 150 || i === 350) {
        mdLines.push("```ts");
      } else if (i === 250 || i === 450) {
        mdLines.push("```");
      } else {
        mdLines.push(`Markdown line ${i} has wrngmd${i} and \`inline_${i}\`.`);
      }
    }
    const mdV1 = mdLines.join("\n");
    const offsetsV1 = buildLineOffsets(mdV1);
    const cache = new SpellcheckTokenizerCache();

    // Check inside the second fenced code block (lines 380..420) after building checkpoints.
    const insideFenceCached = extractPlainProse(mdV1, {
      startOffset: offsetsV1[380] ?? 0,
      endOffset: offsetsV1[420] ?? mdV1.length,
      cache,
      version: 1,
    });
    const insideFenceUncached = extractPlainProse(mdV1, {
      startOffset: offsetsV1[380] ?? 0,
      endOffset: offsetsV1[420] ?? mdV1.length,
    });
    expect(insideFenceCached).toEqual(insideFenceUncached);
    expect(insideFenceCached.text).toBe("");

    // Now check after the fence closes (lines 500..560); resumes from checkpoint around line ~401.
    const afterFenceCached = extractPlainProse(mdV1, {
      startOffset: offsetsV1[500] ?? 0,
      endOffset: offsetsV1[560] ?? mdV1.length,
      cache,
      version: 1,
    });
    const afterFenceUncached = extractPlainProse(mdV1, {
      startOffset: offsetsV1[500] ?? 0,
      endOffset: offsetsV1[560] ?? mdV1.length,
    });
    expect(afterFenceCached).toEqual(afterFenceUncached);
    expect(cache.getLastResumeInfo().offset).toBeGreaterThan(0);

    // Edit line 349 to remove the opening fence at line 350 -> lines 380..420 become prose!
    const mdV2Lines = [...mdLines];
    mdV2Lines[349] = "Removed fence here.";
    const mdV2 = mdV2Lines.join("\n");
    const offsetsV2 = buildLineOffsets(mdV2);

    const toggledCached = extractPlainProse(mdV2, {
      startOffset: offsetsV2[500] ?? 0,
      endOffset: offsetsV2[560] ?? mdV2.length,
      cache,
      version: 2,
      firstEditedLine: 350,
    });
    const toggledUncached = extractPlainProse(mdV2, {
      startOffset: offsetsV2[500] ?? 0,
      endOffset: offsetsV2[560] ?? mdV2.length,
    });
    expect(toggledCached).toEqual(toggledUncached);
  });
});
