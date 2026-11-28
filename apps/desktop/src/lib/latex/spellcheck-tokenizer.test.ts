import { describe, expect, it } from "vitest";
import {
  extractLatexProse,
  extractPlainProse,
  mapCheckRangeToSource,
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
