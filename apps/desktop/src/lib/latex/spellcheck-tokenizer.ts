export interface ProseMappedSegment {
  origStart: number;
  origEnd: number;
  checkStart: number;
  checkEnd: number;
}

export interface SpellcheckPayload {
  text: string;
  segments: ProseMappedSegment[];
}

export interface ExtractProseOptions {
  /** UTF-16 start offset of the target region to emit (still scans earlier text for env/math state). */
  startOffset?: number;
  /** UTF-16 end offset (exclusive) of the target region to emit. */
  endOffset?: number;
  /** Maximum characters to emit in the spellcheck payload. */
  maxChars?: number;
}

const DEFAULT_MAX_CHARS = 16_000;

/** Environments whose entire body is non-prose (math, code, diagrams, comments). */
const SKIPPED_ENVIRONMENTS = new Set([
  "equation",
  "align",
  "alignat",
  "flalign",
  "gather",
  "multline",
  "eqnarray",
  "math",
  "displaymath",
  "split",
  "cases",
  "matrix",
  "pmatrix",
  "bmatrix",
  "Bmatrix",
  "vmatrix",
  "Vmatrix",
  "smallmatrix",
  "subequations",
  "verbatim",
  "Verbatim",
  "lstlisting",
  "minted",
  "alltt",
  "comment",
  "tikzpicture",
  "pgfpicture",
  "axis",
  "filecontents",
]);

/** Environments where `\begin{env}[opts]` optional arg is layout/options rather than prose. */
const SKIP_OPT_ARG_ENVIRONMENTS = new Set([
  "figure",
  "table",
  "tabular",
  "tabularx",
  "longtable",
  "array",
  "minipage",
  "subfigure",
  "wrapfigure",
  "itemize",
  "enumerate",
  "description",
  "algorithm",
  "algorithmic",
  "tcolorbox",
  "multicols",
  "columns",
  "column",
  "adjustbox",
  "sidewaysfigure",
  "sidewaystable",
]);

/** Environments whose mandatory brace arguments after `\begin{env}` are non-prose specs (e.g. column specs, widths). */
const ENV_SKIP_MANDATORY_ARGS: Record<string, number> = {
  tabular: 1,
  "tabular*": 2,
  tabularx: 2,
  tabulary: 2,
  longtable: 1,
  array: 1,
  minipage: 1,
  subfigure: 1,
  wrapfigure: 2,
  wraptable: 2,
  column: 1,
  multicols: 1,
  adjustbox: 1,
};

/** Commands whose optional `[...]` and N mandatory `{...}` arguments are all non-prose. */
const NON_PROSE_COMMANDS: Record<string, number> = {
  // References & citations
  ref: 1,
  eqref: 1,
  pageref: 1,
  autoref: 1,
  nameref: 1,
  cref: 1,
  Cref: 1,
  vref: 1,
  fref: 1,
  cite: 1,
  citep: 1,
  citet: 1,
  citeauthor: 1,
  citeyear: 1,
  citealp: 1,
  citealt: 1,
  autocite: 1,
  textcite: 1,
  parencite: 1,
  footcite: 1,
  nocite: 1,
  fullcite: 1,
  supercite: 1,
  label: 1,
  index: 1,
  gls: 1,
  glspl: 1,
  Gls: 1,
  Glspl: 1,
  acrshort: 1,
  acrlong: 1,
  acrfull: 1,
  ac: 1,
  acp: 1,
  acl: 1,
  acs: 1,

  // Document, packages, files, graphics
  documentclass: 1,
  usepackage: 1,
  RequirePackage: 1,
  ProvidesPackage: 1,
  ProvidesClass: 1,
  input: 1,
  include: 1,
  includeonly: 1,
  subfile: 1,
  bibliography: 1,
  bibliographystyle: 1,
  addbibresource: 1,
  includegraphics: 1,
  graphicspath: 1,
  lstinputlisting: 1,
  verbatiminput: 1,
  import: 2,
  subimport: 2,
  includefrom: 2,
  subincludefrom: 2,

  // Code, URLs, paths
  url: 1,
  path: 1,
  nolinkurl: 1,
  email: 1,
  texttt: 1,
  code: 1,

  // Styling, layout, counters, macros
  pagestyle: 1,
  thispagestyle: 1,
  pagenumbering: 1,
  hypersetup: 1,
  geometry: 1,
  color: 1,
  pagecolor: 1,
  fontfamily: 1,
  fontseries: 1,
  fontshape: 1,
  fontencoding: 1,
  hspace: 1,
  vspace: 1,
  phantom: 1,
  hphantom: 1,
  vphantom: 1,
  rule: 2,
  stepcounter: 1,
  refstepcounter: 1,
  newlength: 1,
  newcounter: 1,
  setlength: 2,
  addtolength: 2,
  setcounter: 2,
  addtocounter: 2,
  colorlet: 2,
  definecolor: 3,
  newcommand: 2,
  renewcommand: 2,
  providecommand: 2,
  DeclareMathOperator: 2,
  DeclareRobustCommand: 2,
  newenvironment: 3,
  renewenvironment: 3,
  newtheorem: 2,
  numberwithin: 2,
  DeclareGraphicsExtensions: 1,
  sisetup: 1,
  tikzset: 1,
  pgfplotsset: 1,
  lstset: 1,
  captionsetup: 1,
  setlist: 1,
  bibpunct: 6,
  labelformat: 2,
  crefname: 3,
  Crefname: 3,
  AtBeginDocument: 1,
  AtEndDocument: 1,
  pretocmd: 4,
  apptocmd: 4,
};

/** Commands that take N non-prose mandatory `{...}` args followed by a prose `{...}` arg. */
const SKIP_THEN_PROSE_COMMANDS: Record<string, number> = {
  href: 1,
  textcolor: 1,
  colorbox: 1,
  fcolorbox: 2,
};

/** Preamble commands whose mandatory `{...}` argument contains user-facing prose. */
const PREAMBLE_PROSE_COMMANDS = new Set(["title", "subtitle", "thanks"]);

/** Single-char accent macros (e.g. \'e, \"o, \^a) and named accent macros (e.g. \c{c}, \H{o}). */
const SINGLE_CHAR_ACCENTS = new Set(["'", '"', "`", "^", "~", "=", "."]);
const NAMED_ACCENTS = new Set(["c", "v", "u", "H", "r", "t", "b", "d", "k"]);

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch);
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function skipHorizontalSpaces(source: string, index: number): number {
  let i = index;
  while (i < source.length && (source[i] === " " || source[i] === "\t")) {
    i++;
  }
  return i;
}

function skipWhitespaceAndComments(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (isWhitespace(ch)) {
      i++;
    } else if (ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
    } else {
      break;
    }
  }
  return i;
}

/** Skip a balanced `{...}` or `[...]` group starting at `index`. Returns index after closing delimiter. */
function skipBalancedGroup(source: string, index: number, open: string, close: string): number {
  if (source[index] !== open) return index;
  let depth = 0;
  let i = index;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return i;
}

/** Read the raw text inside `{...}` starting at `index`. Returns `{ value, nextIndex }` or null. */
function readBraceArg(source: string, index: number): { value: string; nextIndex: number } | null {
  const start = skipWhitespaceAndComments(source, index);
  if (source[start] !== "{") return null;
  const end = skipBalancedGroup(source, start, "{", "}");
  if (end <= start + 1 || source[end - 1] !== "}") return null;
  return { value: source.slice(start + 1, end - 1), nextIndex: end };
}

/** Skip optional `[...]` and `count` mandatory `{...}` arguments. */
function skipCommandArgs(source: string, index: number, mandatoryCount: number): number {
  let i = index;
  if (source[i] === "*") i++;
  let skippedMandatory = 0;
  while (skippedMandatory < mandatoryCount) {
    const next = skipWhitespaceAndComments(source, i);
    if (source[next] === "[") {
      i = skipBalancedGroup(source, next, "[", "]");
      continue;
    }
    if (source[next] === "{") {
      i = skipBalancedGroup(source, next, "{", "}");
      skippedMandatory++;
      continue;
    }
    break;
  }
  // Also skip trailing optional arg if mandatoryCount === 0
  if (mandatoryCount === 0) {
    const next = skipHorizontalSpaces(source, i);
    if (source[next] === "[") {
      i = skipBalancedGroup(source, next, "[", "]");
    }
  }
  return i;
}

/** Find unescaped `\begin{document}` outside comments. Returns its end offset, or -1 if absent. */
function findBeginDocumentEnd(source: string): number {
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "\\") {
      if (source.startsWith("\\begin", i) && !isAsciiLetter(source[i + 6] ?? "")) {
        const arg = readBraceArg(source, i + 6);
        if (arg && arg.value.trim() === "document") {
          return arg.nextIndex;
        }
      }
      i += 2;
      continue;
    }
    i++;
  }
  return -1;
}

/** Find matching `\end{envName}` starting from `index`. Returns offset right after `\end{envName}`. */
function skipToEndEnvironment(source: string, index: number, envName: string): number {
  let i = index;
  const isVerbatimLike =
    envName === "verbatim" ||
    envName === "verbatim*" ||
    envName === "Verbatim" ||
    envName === "lstlisting" ||
    envName === "minted" ||
    envName === "comment" ||
    envName === "filecontents" ||
    envName === "filecontents*";

  while (i < source.length) {
    const ch = source[i] ?? "";
    if (!isVerbatimLike && ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "\\") {
      if (source.startsWith("\\end", i) && !isAsciiLetter(source[i + 4] ?? "")) {
        const arg = readBraceArg(source, i + 4);
        if (arg && arg.value.trim() === envName) {
          return arg.nextIndex;
        }
      }
      i += isVerbatimLike ? 1 : 2;
      continue;
    }
    i++;
  }
  return source.length;
}

function skipAccentMacro(source: string, backslashIndex: number): number | null {
  const next = source[backslashIndex + 1];
  if (!next) return null;

  if (next === "-") {
    return backslashIndex + 2;
  }

  if (SINGLE_CHAR_ACCENTS.has(next)) {
    const after = backslashIndex + 2;
    if (source[after] === "{") {
      return skipBalancedGroup(source, after, "{", "}");
    }
    if (after < source.length && isWordChar(source[after] ?? "")) {
      return after + 1;
    }
    return after;
  }

  if (NAMED_ACCENTS.has(next) && !isAsciiLetter(source[backslashIndex + 2] ?? "")) {
    const after = skipHorizontalSpaces(source, backslashIndex + 2);
    if (source[after] === "{") {
      return skipBalancedGroup(source, after, "{", "}");
    }
  }

  return null;
}

class PayloadBuilder {
  private readonly startOffset: number;
  private readonly endOffset: number;
  private readonly maxChars: number;
  private parts: string[] = [];
  private segments: ProseMappedSegment[] = [];
  private totalLen = 0;
  private needsSpace = false;

  constructor(startOffset: number, endOffset: number, maxChars: number) {
    this.startOffset = startOffset;
    this.endOffset = endOffset;
    this.maxChars = maxChars;
  }

  get isFull(): boolean {
    return this.totalLen >= this.maxChars;
  }

  markBreak(): void {
    if (this.totalLen > 0) {
      this.needsSpace = true;
    }
  }

  pushSlice(source: string, origStart: number, origEnd: number): void {
    if (this.isFull || origEnd <= origStart) return;
    if (origEnd <= this.startOffset || origStart >= this.endOffset) return;

    const clippedStart = Math.max(origStart, this.startOffset);
    const clippedEnd = Math.min(origEnd, this.endOffset);
    if (clippedEnd <= clippedStart) return;

    let slice = source.slice(clippedStart, clippedEnd);
    const effStart = clippedStart;
    let effEnd = clippedEnd;

    const remaining = this.maxChars - this.totalLen - (this.needsSpace ? 1 : 0);
    if (remaining <= 0) {
      this.totalLen = this.maxChars;
      return;
    }
    if (slice.length > remaining) {
      // Avoid cutting through the middle of a word
      let cut = remaining;
      while (cut > 0 && isWordChar(slice[cut - 1] ?? "") && isWordChar(slice[cut] ?? "")) {
        cut--;
      }
      if (cut === 0) {
        this.totalLen = this.maxChars;
        return;
      }
      slice = slice.slice(0, cut);
      effEnd = effStart + cut;
    }

    if (this.needsSpace) {
      const lastPart = this.parts[this.parts.length - 1];
      const prevEndsWithSpace =
        !lastPart || lastPart.length === 0 || isWhitespace(lastPart[lastPart.length - 1] ?? "");
      const nextStartsWithSpace = isWhitespace(slice[0] ?? "");
      if (!prevEndsWithSpace && !nextStartsWithSpace) {
        this.parts.push(" ");
        this.totalLen += 1;
      }
      this.needsSpace = false;
    }

    const checkStart = this.totalLen;
    const checkEnd = checkStart + slice.length;
    this.parts.push(slice);
    this.totalLen = checkEnd;

    const prevSeg = this.segments[this.segments.length - 1];
    if (prevSeg && prevSeg.origEnd === effStart && prevSeg.checkEnd === checkStart) {
      prevSeg.origEnd = effEnd;
      prevSeg.checkEnd = checkEnd;
    } else {
      this.segments.push({
        origStart: effStart,
        origEnd: effEnd,
        checkStart,
        checkEnd,
      });
    }
  }

  build(): SpellcheckPayload {
    return {
      text: this.parts.join(""),
      segments: this.segments,
    };
  }
}

function scanLatexProseRange(
  source: string,
  from: number,
  to: number,
  builder: PayloadBuilder,
): void {
  let i = from;

  while (i < to && !builder.isFull) {
    const ch = source[i] ?? "";

    // Comment: % to end of line
    if (ch === "%") {
      builder.markBreak();
      while (i < to && source[i] !== "\n") i++;
      continue;
    }

    // Math: $$ ... $$ or $ ... $
    if (ch === "$") {
      builder.markBreak();
      if (source[i + 1] === "$") {
        i += 2;
        while (i < to) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "%") {
            while (i < to && source[i] !== "\n") i++;
            continue;
          }
          if (source[i] === "$" && source[i + 1] === "$") {
            i += 2;
            break;
          }
          i++;
        }
      } else {
        i += 1;
        while (i < to) {
          if (source[i] === "\\") {
            i += 2;
            continue;
          }
          if (source[i] === "%") {
            while (i < to && source[i] !== "\n") i++;
            continue;
          }
          // Guard against unclosed `$` while typing: stop at paragraph break (\n\n)
          if (source[i] === "\n" && source[i + 1] === "\n") {
            i += 2;
            break;
          }
          if (source[i] === "$") {
            i += 1;
            break;
          }
          i++;
        }
      }
      continue;
    }

    // Backslash commands, display/inline math \[ \] \( \), accents, verbatim
    if (ch === "\\") {
      const next = source[i + 1] ?? "";

      // Display math \[ ... \]
      if (next === "[") {
        builder.markBreak();
        i += 2;
        while (i < to) {
          if (source[i] === "%") {
            while (i < to && source[i] !== "\n") i++;
            continue;
          }
          if (source[i] === "\\" && source[i + 1] === "]") {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }

      // Inline math \( ... \)
      if (next === "(") {
        builder.markBreak();
        i += 2;
        while (i < to) {
          if (source[i] === "%") {
            while (i < to && source[i] !== "\n") i++;
            continue;
          }
          if (source[i] === "\\" && source[i + 1] === ")") {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }

      // Standalone accent macro starting a word (e.g. \'ecole, \"{U}ber)
      const accentEnd = skipAccentMacro(source, i);
      if (accentEnd !== null) {
        builder.markBreak();
        i = accentEnd;
        while (i < to && isWordChar(source[i] ?? "")) i++;
        continue;
      }

      // Single non-letter control symbol (\%, \$, \&, \\, \,, \ , etc.)
      if (!isAsciiLetter(next)) {
        builder.markBreak();
        i += next ? 2 : 1;
        continue;
      }

      // Named control sequence: \cmdName
      const nameStart = i + 1;
      let nameEnd = nameStart;
      while (nameEnd < to && isAsciiLetter(source[nameEnd] ?? "")) {
        nameEnd++;
      }
      const cmdName = source.slice(nameStart, nameEnd);
      i = nameEnd;

      // Inline verbatim: \verb|...| or \verb*|...|
      if (cmdName === "verb") {
        builder.markBreak();
        if (source[i] === "*") i++;
        if (i < to) {
          const delim = source[i];
          i++;
          while (i < to && source[i] !== delim && source[i] !== "\n") i++;
          if (i < to && source[i] === delim) i++;
        }
        continue;
      }

      if (cmdName === "lstinline") {
        builder.markBreak();
        const afterOpt = skipCommandArgs(source, i, 0);
        i = skipHorizontalSpaces(source, afterOpt);
        if (source[i] === "{") {
          i = skipBalancedGroup(source, i, "{", "}");
        } else if (i < to) {
          const delim = source[i];
          i++;
          while (i < to && source[i] !== delim && source[i] !== "\n") i++;
          if (i < to && source[i] === delim) i++;
        }
        continue;
      }

      // \begin{env} and \end{env}
      if (cmdName === "begin" || cmdName === "end") {
        builder.markBreak();
        const arg = readBraceArg(source, i);
        if (arg) {
          const rawEnv = arg.value.trim();
          const baseEnv = rawEnv.endsWith("*") ? rawEnv.slice(0, -1) : rawEnv;
          i = arg.nextIndex;

          if (cmdName === "begin") {
            if (SKIPPED_ENVIRONMENTS.has(baseEnv)) {
              i = skipToEndEnvironment(source, i, rawEnv);
              continue;
            }
            if (SKIP_OPT_ARG_ENVIRONMENTS.has(baseEnv)) {
              const afterSpaces = skipHorizontalSpaces(source, i);
              if (source[afterSpaces] === "[") {
                i = skipBalancedGroup(source, afterSpaces, "[", "]");
              }
            }
            const mandatorySkip =
              ENV_SKIP_MANDATORY_ARGS[rawEnv] ?? ENV_SKIP_MANDATORY_ARGS[baseEnv];
            if (mandatorySkip) {
              i = skipCommandArgs(source, i, mandatorySkip);
            }
          }
        }
        continue;
      }

      // Non-prose commands whose arguments should be skipped
      if (Object.hasOwn(NON_PROSE_COMMANDS, cmdName)) {
        builder.markBreak();
        const argCount = NON_PROSE_COMMANDS[cmdName] ?? 0;
        i = skipCommandArgs(source, i, argCount);
        continue;
      }

      // Commands that skip N non-prose brace args then have a prose brace arg (e.g. \href, \textcolor)
      if (Object.hasOwn(SKIP_THEN_PROSE_COMMANDS, cmdName)) {
        builder.markBreak();
        const skipCount = SKIP_THEN_PROSE_COMMANDS[cmdName] ?? 0;
        i = skipCommandArgs(source, i, skipCount);
        continue;
      }

      // Default command (e.g. \textbf, \emph, \section, \caption, \footnote):
      // skip optional `*` and optional `[...]` (if non-prose options like \hyperref[lbl]{text});
      // let `{...}` body be scanned naturally as prose.
      builder.markBreak();
      if (source[i] === "*") i++;
      if (cmdName === "hyperref") {
        const afterSpaces = skipHorizontalSpaces(source, i);
        if (source[afterSpaces] === "[") {
          i = skipBalancedGroup(source, afterSpaces, "[", "]");
        }
      }
      continue;
    }

    // Structural delimiters & ties: treat as breaks without emitting them
    if (ch === "{" || ch === "}" || ch === "~" || ch === "&") {
      builder.markBreak();
      i++;
      continue;
    }

    // URLs in prose (e.g. https://example.com/foo)
    if (
      (ch === "h" && (source.startsWith("https://", i) || source.startsWith("http://", i))) ||
      (ch === "w" && source.startsWith("www.", i))
    ) {
      builder.markBreak();
      while (
        i < to &&
        !isWhitespace(source[i] ?? "") &&
        !"{}[]()<>\"',;".includes(source[i] ?? "")
      ) {
        i++;
      }
      continue;
    }

    // Word token: check for glued LaTeX accent macros / discretionary hyphens (e.g. caf\'e, Schr\"odinger, algo\-rithm)
    // or code-like identifiers with `_` or digits (e.g. fig_1, v2)
    if (isWordChar(ch)) {
      const wordStart = i;
      let hasSkippedPattern = false;

      while (i < to) {
        const c = source[i] ?? "";
        if (isWordChar(c)) {
          if (c === "_" || (c >= "0" && c <= "9")) {
            hasSkippedPattern = true;
          }
          i++;
          continue;
        }
        if (c === "\\") {
          const accentEnd = skipAccentMacro(source, i);
          if (accentEnd !== null) {
            hasSkippedPattern = true;
            i = accentEnd;
            continue;
          }
        }
        break;
      }

      if (hasSkippedPattern) {
        builder.markBreak();
      } else {
        builder.pushSlice(source, wordStart, i);
      }
      continue;
    }

    // Regular whitespace & punctuation (preserve spaces, newlines, apostrophes, hyphens, commas, periods)
    const runStart = i;
    while (i < to) {
      const c = source[i] ?? "";
      if (
        c === "%" ||
        c === "$" ||
        c === "\\" ||
        c === "{" ||
        c === "}" ||
        c === "~" ||
        c === "&" ||
        isWordChar(c)
      ) {
        break;
      }
      i++;
    }
    builder.pushSlice(source, runStart, i);
  }
}

/**
 * Extracts prose spans from LaTeX source for spellchecking while skipping commands,
 * non-prose command arguments, math, verbatim blocks, comments, and preamble macros.
 */
export function extractLatexProse(
  source: string,
  options: ExtractProseOptions = {},
): SpellcheckPayload {
  const startOffset = Math.max(0, options.startOffset ?? 0);
  const endOffset = Math.min(source.length, options.endOffset ?? source.length);
  const maxChars = Math.max(0, options.maxChars ?? DEFAULT_MAX_CHARS);

  if (source.length === 0 || endOffset <= startOffset || maxChars === 0) {
    return { text: "", segments: [] };
  }

  const builder = new PayloadBuilder(startOffset, endOffset, maxChars);
  const beginDocEnd = findBeginDocumentEnd(source);

  if (beginDocEnd !== -1) {
    // Scan preamble only for user-facing prose commands (\title, \subtitle, \thanks)
    if (startOffset < beginDocEnd) {
      let i = 0;
      while (i < beginDocEnd && i < endOffset && !builder.isFull) {
        const ch = source[i] ?? "";
        if (ch === "%") {
          while (i < beginDocEnd && source[i] !== "\n") i++;
          continue;
        }
        if (ch === "\\") {
          const nameStart = i + 1;
          let nameEnd = nameStart;
          while (nameEnd < beginDocEnd && isAsciiLetter(source[nameEnd] ?? "")) {
            nameEnd++;
          }
          const cmdName = source.slice(nameStart, nameEnd);
          if (PREAMBLE_PROSE_COMMANDS.has(cmdName)) {
            let argPos = skipHorizontalSpaces(source, nameEnd);
            if (source[argPos] === "[") {
              argPos = skipBalancedGroup(source, argPos, "[", "]");
              argPos = skipHorizontalSpaces(source, argPos);
            }
            if (source[argPos] === "{") {
              const groupEnd = skipBalancedGroup(source, argPos, "{", "}");
              builder.markBreak();
              scanLatexProseRange(source, argPos + 1, Math.min(groupEnd - 1, endOffset), builder);
              i = groupEnd;
              continue;
            }
          }
          i = Math.max(nameEnd, i + 2);
          continue;
        }
        i++;
      }
      builder.markBreak();
    }

    if (endOffset > beginDocEnd && !builder.isFull) {
      scanLatexProseRange(source, beginDocEnd, endOffset, builder);
    }
  } else {
    // No \begin{document}: treat entire file (e.g. \input chapter) as document body
    scanLatexProseRange(source, 0, endOffset, builder);
  }

  return builder.build();
}

/**
 * Extracts prose spans from Markdown / plain text, skipping fenced code blocks,
 * inline code spans, and URLs.
 */
export function extractPlainProse(
  source: string,
  options: ExtractProseOptions = {},
): SpellcheckPayload {
  const startOffset = Math.max(0, options.startOffset ?? 0);
  const endOffset = Math.min(source.length, options.endOffset ?? source.length);
  const maxChars = Math.max(0, options.maxChars ?? DEFAULT_MAX_CHARS);

  if (source.length === 0 || endOffset <= startOffset || maxChars === 0) {
    return { text: "", segments: [] };
  }

  const builder = new PayloadBuilder(startOffset, endOffset, maxChars);
  let i = 0;
  let inFence = false;

  while (i < endOffset && !builder.isFull) {
    const atLineStart = i === 0 || source[i - 1] === "\n";
    if (atLineStart && source.startsWith("```", i)) {
      inFence = !inFence;
      builder.markBreak();
      while (i < endOffset && source[i] !== "\n") i++;
      if (i < endOffset) i++;
      continue;
    }
    if (inFence) {
      while (i < endOffset && source[i] !== "\n") i++;
      if (i < endOffset) i++;
      continue;
    }

    const ch = source[i] ?? "";
    if (ch === "`") {
      builder.markBreak();
      i++;
      while (i < endOffset && source[i] !== "`" && source[i] !== "\n") i++;
      if (i < endOffset && source[i] === "`") i++;
      continue;
    }

    if (
      (ch === "h" && (source.startsWith("https://", i) || source.startsWith("http://", i))) ||
      (ch === "w" && source.startsWith("www.", i))
    ) {
      builder.markBreak();
      while (
        i < endOffset &&
        !isWhitespace(source[i] ?? "") &&
        !"()[]<>\"',;".includes(source[i] ?? "")
      ) {
        i++;
      }
      continue;
    }

    const runStart = i;
    while (i < endOffset) {
      const c = source[i] ?? "";
      if (c === "`" || c === "\n") break;
      if (
        (c === "h" && (source.startsWith("https://", i) || source.startsWith("http://", i))) ||
        (c === "w" && source.startsWith("www.", i))
      ) {
        break;
      }
      i++;
    }
    if (i === runStart) {
      builder.pushSlice(source, i, i + 1);
      i++;
    } else {
      builder.pushSlice(source, runStart, i);
    }
  }

  return builder.build();
}

/**
 * Maps a UTF-16 range `[checkStart, checkEnd)` returned by the spellchecker back to its
 * original UTF-16 range in the source document.
 */
export function mapCheckRangeToSource(
  payload: SpellcheckPayload,
  checkStart: number,
  checkEnd: number,
): { start: number; end: number } | null {
  if (checkEnd <= checkStart || payload.segments.length === 0) return null;

  let lo = 0;
  let hi = payload.segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = payload.segments[mid];
    if (!seg) break;
    if (checkStart < seg.checkStart) {
      hi = mid - 1;
    } else if (checkStart >= seg.checkEnd) {
      lo = mid + 1;
    } else {
      if (checkEnd > seg.checkEnd) return null;
      const offset = checkStart - seg.checkStart;
      return {
        start: seg.origStart + offset,
        end: seg.origStart + offset + (checkEnd - checkStart),
      };
    }
  }

  return null;
}
