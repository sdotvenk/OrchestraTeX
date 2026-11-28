export interface ProseMappedSegment {
  origStart: number;
  origEnd: number;
  checkStart: number;
  checkEnd: number;
}

export interface SpellcheckPayload {
  text: string;
  segments: ProseMappedSegment[];
  truncated?: boolean;
}

export interface ExtractProseOptions {
  /** UTF-16 start offset of the target region to emit (still scans earlier text for env/math state). */
  startOffset?: number;
  /** UTF-16 end offset (exclusive) of the target region to emit. */
  endOffset?: number;
  /** Maximum characters to emit in the spellcheck payload. */
  maxChars?: number;
  /** Optional checkpoint cache to resume scanning from the nearest checkpoint before the viewport. */
  cache?: SpellcheckTokenizerCache;
  /** Model version associated with `source` when using `cache`. */
  version?: number;
  /** First 1-based line modified since the cached version (invalidates checkpoints at/after this line). */
  firstEditedLine?: number;
}

const DEFAULT_MAX_CHARS = 16_000;
const CHECKPOINT_LINE_INTERVAL = 200;

export interface TokenizerCheckpointInfo {
  version: number;
  line: number;
  offset: number;
}

type CachedCheckpoint =
  | { kind: "latex"; version: number; line: number; offset: number }
  | { kind: "plain"; version: number; line: number; offset: number; inFence: boolean };

function countNewlines(source: string, from: number, to: number): number {
  let count = 0;
  let pos = from;
  while (pos < to) {
    const nl = source.indexOf("\n", pos);
    if (nl === -1 || nl >= to) break;
    count++;
    pos = nl + 1;
  }
  return count;
}

/**
 * Caches tokenizer parser state at line checkpoints (every ~200 lines) keyed by
 * model version and line, supporting incremental invalidation from the first edited line.
 */
export class SpellcheckTokenizerCache {
  private mode: "latex" | "plain" | null = null;
  private version: number | null = null;
  private lastSource: string | null = null;
  private invalidatedForPendingVersion = false;
  private beginDocEnd: number | null = null;
  private beginDocLine = Number.POSITIVE_INFINITY;
  private beginDocScanFromOffset = 0;
  private checkpoints: CachedCheckpoint[] = [];
  private lastResumedOffset = 0;
  private lastResumedLine = 1;

  clear(): void {
    this.mode = null;
    this.version = null;
    this.lastSource = null;
    this.invalidatedForPendingVersion = false;
    this.beginDocEnd = null;
    this.beginDocLine = Number.POSITIVE_INFINITY;
    this.beginDocScanFromOffset = 0;
    this.checkpoints = [];
    this.lastResumedOffset = 0;
    this.lastResumedLine = 1;
  }

  /** Invalidates cached state from `line` (1-based) onward. */
  invalidateFromLine(line: number, nextVersion?: number): void {
    const targetLine = Math.max(1, line);
    let cut = this.checkpoints.length;
    for (let i = 0; i < this.checkpoints.length; i++) {
      const cp = this.checkpoints[i];
      if (cp && cp.line >= targetLine) {
        cut = i;
        break;
      }
    }
    if (cut < this.checkpoints.length) {
      this.checkpoints.length = cut;
    }

    if (this.beginDocEnd !== null) {
      if (this.beginDocEnd === -1) {
        // Re-scan for `\begin{document}` from a safe checkpoint strictly before `targetLine - 1`
        // (guards against `\begin` at the end of `targetLine - 1` paired with `{document}` on `targetLine`).
        let resumeOffset = 0;
        for (let i = this.checkpoints.length - 1; i >= 0; i--) {
          const cp = this.checkpoints[i];
          if (cp && cp.line < targetLine - 1) {
            resumeOffset = cp.offset;
            break;
          }
        }
        this.beginDocEnd = null;
        this.beginDocLine = Number.POSITIVE_INFINITY;
        this.beginDocScanFromOffset = resumeOffset;
      } else if (targetLine <= this.beginDocLine) {
        this.beginDocEnd = null;
        this.beginDocLine = Number.POSITIVE_INFINITY;
        this.beginDocScanFromOffset = 0;
        this.checkpoints = [];
      }
    }

    if (nextVersion !== undefined) {
      this.version = nextVersion;
      this.invalidatedForPendingVersion = false;
      for (const cp of this.checkpoints) {
        cp.version = nextVersion;
      }
    } else {
      this.invalidatedForPendingVersion = true;
    }
    this.lastSource = null;
  }

  getCheckpoints(): readonly TokenizerCheckpointInfo[] {
    return this.checkpoints.map(({ version, line, offset }) => ({ version, line, offset }));
  }

  getLastResumeInfo(): { offset: number; line: number } {
    return { offset: this.lastResumedOffset, line: this.lastResumedLine };
  }

  /** @internal */
  prepareForRun(
    mode: "latex" | "plain",
    source: string,
    version?: number,
    firstEditedLine?: number,
  ): number {
    if (this.mode !== null && this.mode !== mode) {
      this.clear();
    }
    this.mode = mode;

    if (version !== undefined) {
      if (this.version !== null && this.version !== version) {
        if (firstEditedLine !== undefined) {
          this.invalidateFromLine(firstEditedLine, version);
        } else if (this.invalidatedForPendingVersion) {
          this.version = version;
          this.invalidatedForPendingVersion = false;
          for (const cp of this.checkpoints) {
            cp.version = version;
          }
        } else {
          this.clear();
          this.mode = mode;
          this.version = version;
        }
      } else if (firstEditedLine !== undefined) {
        this.invalidateFromLine(firstEditedLine, version);
      } else {
        this.version = version;
        this.invalidatedForPendingVersion = false;
      }
      return this.version ?? version;
    }

    if (this.lastSource !== source) {
      this.clear();
      this.mode = mode;
      this.lastSource = source;
    }
    return 0;
  }

  /** @internal */
  getBeginDocState(): {
    known: boolean;
    end: number;
    line: number;
    scanFromOffset: number;
  } {
    if (this.beginDocEnd !== null) {
      return {
        known: true,
        end: this.beginDocEnd,
        line: this.beginDocLine,
        scanFromOffset: 0,
      };
    }
    return {
      known: false,
      end: -1,
      line: Number.POSITIVE_INFINITY,
      scanFromOffset: this.beginDocScanFromOffset,
    };
  }

  /** @internal */
  setBeginDocFound(end: number, line: number): void {
    if (this.beginDocScanFromOffset > 0) {
      // Previously assumed no `\begin{document}`; lines before it are now preamble.
      this.checkpoints = [];
    }
    this.beginDocEnd = end;
    this.beginDocLine = line;
    this.beginDocScanFromOffset = 0;
  }

  /** @internal */
  setBeginDocMissing(): void {
    this.beginDocEnd = -1;
    this.beginDocLine = Number.POSITIVE_INFINITY;
    this.beginDocScanFromOffset = 0;
  }

  /** @internal */
  findNearestCheckpoint(maxOffset: number, minOffset = 0): CachedCheckpoint | null {
    let lo = 0;
    let hi = this.checkpoints.length - 1;
    let best: CachedCheckpoint | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cp = this.checkpoints[mid];
      if (!cp) break;
      if (cp.offset <= maxOffset) {
        if (cp.offset >= minOffset) {
          best = cp;
        }
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  /** @internal */
  recordLatexCheckpoint(version: number, line: number, offset: number): void {
    const last = this.checkpoints[this.checkpoints.length - 1];
    if (last && (offset <= last.offset || line <= last.line)) return;
    this.checkpoints.push({ kind: "latex", version, line, offset });
  }

  /** @internal */
  recordPlainCheckpoint(version: number, line: number, offset: number, inFence: boolean): void {
    const last = this.checkpoints[this.checkpoints.length - 1];
    if (last && (offset <= last.offset || line <= last.line)) return;
    this.checkpoints.push({ kind: "plain", version, line, offset, inFence });
  }

  /** @internal */
  setLastResumeInfo(offset: number, line: number): void {
    this.lastResumedOffset = offset;
    this.lastResumedLine = line;
  }
}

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
  bibitem: 1,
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

  // Styling, layout, counters, fonts, glossaries, macros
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
  setmainfont: 1,
  setromanfont: 1,
  setsansfont: 1,
  setmonofont: 1,
  setmathfont: 1,
  defaultfontfeatures: 1,
  setCJKmainfont: 1,
  setCJKsansfont: 1,
  setCJKmonofont: 1,
  newfontfamily: 2,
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
  newglossaryentry: 2,
  DeclareMathOperator: 2,
  newenvironment: 3,
  renewenvironment: 3,
  newtheorem: 2,
  numberwithin: 2,
  DeclareGraphicsExtensions: 1,
  sisetup: 1,
  tikzset: 1,
  pgfplotsset: 1,
  lstset: 1,
  lstdefinestyle: 2,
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

/** Commands whose `{...}` argument contains a literal URL/path where `%` is not a comment. */
const URL_ARG_COMMANDS = new Set(["url", "nolinkurl", "path"]);

/** Commands that take N non-prose mandatory `{...}` args followed by a prose `{...}` arg. */
const SKIP_THEN_PROSE_COMMANDS: Record<string, number> = {
  href: 1,
  hyperlink: 1,
  hypertarget: 1,
  newacronym: 2,
  textcolor: 1,
  colorbox: 1,
  fcolorbox: 2,
};

/** Inline formatting commands whose `{...}` group can be glued to adjacent word letters (e.g. `\textit{cat}s`). */
const INLINE_FORMATTING_COMMANDS = new Set([
  "textbf",
  "textit",
  "emph",
  "underline",
  "textrm",
  "textsf",
  "textsc",
  "textsl",
  "textup",
  "textmd",
  "textnormal",
  "mbox",
  "fbox",
  "uline",
  "sout",
  "uuline",
  "uwave",
  "text",
  "textcolor",
  "colorbox",
  "fcolorbox",
  "href",
  "hyperlink",
  "hypertarget",
  "enquote",
  "textquote",
]);

/** Macro definition commands supporting optional `*`, braced or bare `\cmd`, optional args, and body `{...}`. */
const NEWCOMMAND_COMMANDS = new Set([
  "newcommand",
  "renewcommand",
  "providecommand",
  "DeclareRobustCommand",
]);

const DEF_COMMANDS = new Set(["def", "gdef", "edef", "xdef"]);

const CITE_COMMAND_RE =
  /^(?:[Cc]ite|(?:[Aa]uto|[Tt]ext|[Pp]aren|[Ff]oot(?:full)?|[Ff]ull|[Ss]uper|[Ss]mart|[Nn]o|[Vv]ol|[Pp]vol|[Ff]vol|[Tt]vol|[Aa]vol|[Ss]vol|[Nn]ote|[Pp]note|[Ff]note)[Cc]ite)[a-zA-Z]*$/;

/** Preamble commands whose mandatory `{...}` argument contains user-facing prose. */
const PREAMBLE_PROSE_COMMANDS = new Set(["title", "subtitle", "thanks"]);

/** Single-char accent macros (e.g. \'e, \"o, \^a) mapped to Unicode combining marks. */
const SINGLE_CHAR_ACCENTS: Record<string, string> = {
  "'": "\u0301",
  '"': "\u0308",
  "`": "\u0300",
  "^": "\u0302",
  "~": "\u0303",
  "=": "\u0304",
  ".": "\u0307",
};

/** Named accent macros (e.g. \c{c}, \H{o}) mapped to Unicode combining marks. */
const NAMED_ACCENTS: Record<string, string> = {
  c: "\u0327",
  v: "\u030C",
  u: "\u0306",
  H: "\u030B",
  r: "\u030A",
  t: "\u0361",
  b: "\u0331",
  d: "\u0323",
  k: "\u0328",
};

const SPECIAL_LETTERS: Record<string, string> = {
  i: "i",
  j: "j",
  aa: "å",
  AA: "Å",
  ae: "æ",
  AE: "Æ",
  oe: "œ",
  OE: "Œ",
  o: "ø",
  O: "Ø",
  ss: "ß",
  l: "ł",
  L: "Ł",
};

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiAlnum(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isWordChar(ch: string): boolean {
  return /[\p{L}\p{N}_]/u.test(ch);
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isEmailLocalChar(ch: string, allowPercent: boolean): boolean {
  return (
    isAsciiAlnum(ch) ||
    ch === "." ||
    ch === "_" ||
    ch === "+" ||
    ch === "-" ||
    (allowPercent && ch === "%")
  );
}

/** Match an email address starting at `start` (bounded by `limit`). Returns end offset or -1. */
function matchEmailEnd(
  source: string,
  start: number,
  limit: number,
  allowPercent: boolean,
): number {
  const first = source[start] ?? "";
  if (!isAsciiAlnum(first)) return -1;

  let i = start;
  while (i < limit && isEmailLocalChar(source[i] ?? "", allowPercent)) {
    i++;
  }
  if (i === start || i >= limit || source[i] !== "@") return -1;
  // Disallow trailing dot right before '@'
  if (source[i - 1] === ".") return -1;
  i++; // skip '@'

  let labelCount = 0;
  let lastLabelLen = 0;
  let lastLabelLettersOnly = true;

  while (i < limit) {
    const labelStart = i;
    let lettersOnly = true;
    while (i < limit) {
      const ch = source[i] ?? "";
      if (isAsciiAlnum(ch)) {
        if (!isAsciiLetter(ch)) lettersOnly = false;
        i++;
      } else if (ch === "-" && i > labelStart) {
        lettersOnly = false;
        i++;
      } else {
        break;
      }
    }
    const labelLen = i - labelStart;
    if (labelLen === 0 || source[i - 1] === "-") {
      if (labelCount >= 2 && lastLabelLen >= 2 && lastLabelLettersOnly) {
        return labelStart - 1;
      }
      return -1;
    }
    labelCount++;
    lastLabelLen = labelLen;
    lastLabelLettersOnly = lettersOnly;

    if (i < limit && source[i] === ".") {
      i++;
      continue;
    }
    break;
  }

  return labelCount >= 2 && lastLabelLen >= 2 && lastLabelLettersOnly ? i : -1;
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

/** If `newlineIndex` starts a blank line (paragraph break), return the index right after it. */
function skipBlankLineBreak(source: string, newlineIndex: number): number | null {
  let j = newlineIndex + 1;
  while (j < source.length && (source[j] === " " || source[j] === "\t" || source[j] === "\r")) {
    j++;
  }
  if (j < source.length && source[j] === "\n") {
    return j + 1;
  }
  return null;
}

/**
 * Skip a balanced `{...}` or `[...]` group starting at `index`.
 * Stops at a blank line so a stray unclosed delimiter cannot swallow the rest of the file.
 */
function skipBalancedGroup(
  source: string,
  index: number,
  open: string,
  close: string,
  literalPercent = false,
): number {
  if (source[index] !== open) return index;
  let depth = 0;
  let i = index;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (!literalPercent && ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n") {
      const afterBlank = skipBlankLineBreak(source, i);
      if (afterBlank !== null) {
        return afterBlank;
      }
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
function skipCommandArgs(
  source: string,
  index: number,
  mandatoryCount: number,
  literalPercent = false,
): number {
  let i = index;
  if (source[i] === "*") i++;
  let skippedMandatory = 0;
  while (skippedMandatory < mandatoryCount) {
    const next = skipWhitespaceAndComments(source, i);
    if (source[next] === "[") {
      const end = skipBalancedGroup(source, next, "[", "]");
      i = end;
      if (source[end - 1] !== "]") break;
      continue;
    }
    if (source[next] === "{") {
      const end = skipBalancedGroup(source, next, "{", "}", literalPercent);
      i = end;
      skippedMandatory++;
      if (source[end - 1] !== "}") break;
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

/** Skip multicite commands such as `\cites[pre]{a}[post]{b}` or `\Autocites(global){a}{b}`. */
function skipMulticiteArgs(source: string, index: number): number {
  let i = index;
  if (source[i] === "*") i++;
  let skippedGroup = false;
  while (i < source.length) {
    const next = skipWhitespaceAndComments(source, i);
    const ch = source[next] ?? "";
    if (ch === "(") {
      const end = skipBalancedGroup(source, next, "(", ")");
      i = end;
      if (source[end - 1] !== ")") break;
      continue;
    }
    if (ch === "[") {
      const end = skipBalancedGroup(source, next, "[", "]");
      i = end;
      if (source[end - 1] !== "]") break;
      continue;
    }
    if (ch === "{") {
      const end = skipBalancedGroup(source, next, "{", "}");
      i = end;
      skippedGroup = true;
      if (source[end - 1] !== "}") break;
      continue;
    }
    break;
  }
  return skippedGroup ? i : index;
}

/** Skip `\newcommand`, `\renewcommand`, `\providecommand`, `\DeclareRobustCommand` (braced or bare `\cmd`). */
function skipNewCommandArgs(source: string, index: number): number {
  let i = index;
  if (source[i] === "*") i++;
  i = skipWhitespaceAndComments(source, i);
  if (source[i] === "{") {
    const end = skipBalancedGroup(source, i, "{", "}");
    if (source[end - 1] !== "}") return end;
    i = end;
  } else if (source[i] === "\\") {
    i++;
    if (isAsciiLetter(source[i] ?? "")) {
      while (i < source.length && isAsciiLetter(source[i] ?? "")) i++;
    } else if (i < source.length) {
      i++;
    }
  } else {
    return index;
  }
  while (i < source.length) {
    const next = skipWhitespaceAndComments(source, i);
    if (source[next] === "[") {
      const end = skipBalancedGroup(source, next, "[", "]");
      i = end;
      if (source[end - 1] !== "]") return end;
      continue;
    }
    if (source[next] === "{") {
      return skipBalancedGroup(source, next, "{", "}");
    }
    break;
  }
  return i;
}

/** Skip `\def`, `\gdef`, `\edef`, `\xdef` parameter text and macro body `{...}`. */
function skipDefCommandArgs(source: string, index: number): number {
  let i = skipWhitespaceAndComments(source, index);
  if (source[i] !== "\\") return index;
  i++;
  if (isAsciiLetter(source[i] ?? "")) {
    while (i < source.length && isAsciiLetter(source[i] ?? "")) i++;
  } else if (i < source.length) {
    i++;
  }
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "{") {
      return skipBalancedGroup(source, i, "{", "}");
    }
    if (ch === "}") {
      return i;
    }
    if (ch === "%") {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "\n") {
      const afterBlank = skipBlankLineBreak(source, i);
      if (afterBlank !== null) return afterBlank;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    i++;
  }
  return i;
}

/** Find unescaped `\begin{document}` outside comments starting at `from`. Returns its end offset, or -1 if absent. */
function findBeginDocumentEnd(source: string, from = 0): number {
  let i = from;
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

interface ParsedTokenReplacement {
  text: string;
  nextIndex: number;
}

function parseAccentBase(source: string, index: number): ParsedTokenReplacement | null {
  const ch = source[index] ?? "";
  if (!ch) return null;

  if (ch === "{") {
    let inner = skipHorizontalSpaces(source, index + 1);
    let base: string | null = null;
    if (source[inner] === "\\") {
      const nameStart = inner + 1;
      let nameEnd = nameStart;
      while (nameEnd < source.length && isAsciiLetter(source[nameEnd] ?? "")) nameEnd++;
      const cmd = source.slice(nameStart, nameEnd);
      if (cmd === "i" || cmd === "j") {
        base = cmd;
        inner = nameEnd;
      }
    } else if (isAsciiLetter(source[inner] ?? "")) {
      base = source[inner] ?? "";
      inner++;
    }
    if (!base) return null;
    inner = skipHorizontalSpaces(source, inner);
    if (source[inner] !== "}") return null;
    return { text: base, nextIndex: inner + 1 };
  }

  if (ch === "\\") {
    const nameStart = index + 1;
    let nameEnd = nameStart;
    while (nameEnd < source.length && isAsciiLetter(source[nameEnd] ?? "")) nameEnd++;
    const cmd = source.slice(nameStart, nameEnd);
    if (cmd === "i" || cmd === "j") {
      return { text: cmd, nextIndex: nameEnd };
    }
    return null;
  }

  if (isAsciiLetter(ch)) {
    return { text: ch, nextIndex: index + 1 };
  }

  return null;
}

/** Parse a LaTeX accent macro or special letter starting at `backslashIndex` (`\...`). */
function parseAccentMacro(source: string, backslashIndex: number): ParsedTokenReplacement | null {
  const next = source[backslashIndex + 1];
  if (!next) return null;

  const singleCombining = SINGLE_CHAR_ACCENTS[next];
  if (singleCombining) {
    const after = skipHorizontalSpaces(source, backslashIndex + 2);
    const target = parseAccentBase(source, after);
    if (!target) return null;
    return {
      text: `${target.text}${singleCombining}`.normalize("NFC"),
      nextIndex: target.nextIndex,
    };
  }

  const namedCombining = NAMED_ACCENTS[next];
  if (namedCombining && !isAsciiLetter(source[backslashIndex + 2] ?? "")) {
    const after = skipHorizontalSpaces(source, backslashIndex + 2);
    const target = parseAccentBase(source, after);
    if (!target) return null;
    return {
      text: `${target.text}${namedCombining}`.normalize("NFC"),
      nextIndex: target.nextIndex,
    };
  }

  if (isAsciiLetter(next)) {
    let nameEnd = backslashIndex + 1;
    while (nameEnd < source.length && isAsciiLetter(source[nameEnd] ?? "")) nameEnd++;
    const cmd = source.slice(backslashIndex + 1, nameEnd);
    const special = SPECIAL_LETTERS[cmd];
    if (special) {
      return { text: special, nextIndex: nameEnd };
    }
  }

  return null;
}

/** Parse a brace-wrapped accent macro such as `{\"o}`, `{\H o}`, `{\c c}`, `{\'e}`, or `{\ss}`. */
function parseBraceAccentMacro(source: string, braceIndex: number): ParsedTokenReplacement | null {
  if (source[braceIndex] !== "{") return null;
  const pos = skipHorizontalSpaces(source, braceIndex + 1);
  if (source[pos] !== "\\") return null;
  const accent = parseAccentMacro(source, pos);
  if (!accent) return null;
  const after = skipHorizontalSpaces(source, accent.nextIndex);
  if (source[after] !== "}") return null;
  return { text: accent.text, nextIndex: after + 1 };
}

class PayloadBuilder {
  private readonly startOffset: number;
  private readonly endOffset: number;
  private readonly maxChars: number;
  private parts: string[] = [];
  private segments: ProseMappedSegment[] = [];
  private totalLen = 0;
  private needsSpace = false;
  private lastWasMapped = false;
  private truncated = false;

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

  private flushSpaceIfNeeded(nextStartsWithSpace: boolean): void {
    if (!this.needsSpace) return;
    const lastPart = this.parts[this.parts.length - 1];
    const prevEndsWithSpace =
      !lastPart || lastPart.length === 0 || isWhitespace(lastPart[lastPart.length - 1] ?? "");
    if (!prevEndsWithSpace && !nextStartsWithSpace) {
      this.parts.push(" ");
      this.totalLen += 1;
    }
    this.needsSpace = false;
  }

  pushMapped(origStart: number, origEnd: number, replacement: string): void {
    if (this.isFull || origEnd <= origStart || replacement.length === 0) return;
    if (origEnd <= this.startOffset || origStart >= this.endOffset) return;

    const remaining = this.maxChars - this.totalLen - (this.needsSpace ? 1 : 0);
    if (remaining < replacement.length) {
      this.totalLen = this.maxChars;
      this.truncated = true;
      return;
    }

    this.flushSpaceIfNeeded(isWhitespace(replacement[0] ?? ""));

    const checkStart = this.totalLen;
    const checkEnd = checkStart + replacement.length;
    this.parts.push(replacement);
    this.totalLen = checkEnd;
    this.lastWasMapped = true;

    this.segments.push({
      origStart,
      origEnd,
      checkStart,
      checkEnd,
    });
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
      this.truncated = true;
      return;
    }
    if (slice.length > remaining) {
      this.truncated = true;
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

    this.flushSpaceIfNeeded(isWhitespace(slice[0] ?? ""));

    const checkStart = this.totalLen;
    const checkEnd = checkStart + slice.length;
    this.parts.push(slice);
    this.totalLen = checkEnd;

    const prevSeg = this.segments[this.segments.length - 1];
    if (
      prevSeg &&
      !this.lastWasMapped &&
      prevSeg.origEnd === effStart &&
      prevSeg.checkEnd === checkStart
    ) {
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
    this.lastWasMapped = false;
  }

  build(): SpellcheckPayload {
    return {
      text: this.parts.join(""),
      segments: this.segments,
      truncated: this.truncated,
    };
  }
}

type WordPiece =
  | { kind: "slice"; start: number; end: number }
  | { kind: "mapped"; start: number; end: number; text: string };

/**
 * Consumes a word token starting at `from`, handling inline and brace-wrapped accent macros
 * (emitting NFC Unicode accented letters) and skipping words with discretionary hyphens (`\-`),
 * underscores (`_`), or digits.
 */
function consumeWordToken(
  source: string,
  from: number,
  to: number,
  builder: PayloadBuilder,
): number {
  let i = from;
  let hasSkippedPattern = false;
  const pieces: WordPiece[] = [];
  let sliceStart = i;

  const flushSlice = (end: number) => {
    if (end > sliceStart) {
      pieces.push({ kind: "slice", start: sliceStart, end });
    }
  };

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
      if (source[i + 1] === "-") {
        hasSkippedPattern = true;
        i += 2;
        sliceStart = i;
        continue;
      }
      const accent = parseAccentMacro(source, i);
      if (accent !== null && accent.nextIndex <= to) {
        flushSlice(i);
        pieces.push({ kind: "mapped", start: i, end: accent.nextIndex, text: accent.text });
        i = accent.nextIndex;
        sliceStart = i;
        continue;
      }
    }
    if (c === "{") {
      const braceAccent = parseBraceAccentMacro(source, i);
      if (braceAccent !== null && braceAccent.nextIndex <= to) {
        flushSlice(i);
        pieces.push({
          kind: "mapped",
          start: i,
          end: braceAccent.nextIndex,
          text: braceAccent.text,
        });
        i = braceAccent.nextIndex;
        sliceStart = i;
        continue;
      }
    }
    break;
  }

  flushSlice(i);

  if (hasSkippedPattern) {
    builder.markBreak();
  } else {
    for (const piece of pieces) {
      if (piece.kind === "slice") {
        builder.pushSlice(source, piece.start, piece.end);
      } else {
        builder.pushMapped(piece.start, piece.end, piece.text);
      }
    }
  }

  return i;
}

interface LatexCheckpointTracker {
  nextCheckpointLine: number;
  lastLinePos: number;
  currentLine: number;
  record: (line: number, offset: number) => void;
}

function scanLatexProseRange(
  source: string,
  from: number,
  to: number,
  builder: PayloadBuilder,
  tracker?: LatexCheckpointTracker,
): void {
  let i = from;

  while (i < to && !builder.isFull) {
    if (tracker && i - tracker.lastLinePos >= 200) {
      tracker.currentLine += countNewlines(source, tracker.lastLinePos, i);
      tracker.lastLinePos = i;
      if (tracker.currentLine >= tracker.nextCheckpointLine) {
        tracker.record(tracker.currentLine, i);
        tracker.nextCheckpointLine = tracker.currentLine + CHECKPOINT_LINE_INTERVAL;
      }
    }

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
      if (parseAccentMacro(source, i) !== null) {
        i = consumeWordToken(source, i, to, builder);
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

      if (cmdName === "mintinline") {
        builder.markBreak();
        const afterLang = skipCommandArgs(source, i, 1);
        i = skipHorizontalSpaces(source, afterLang);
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

      // Macro definitions (\def, \newcommand, \renewcommand, etc.)
      if (DEF_COMMANDS.has(cmdName)) {
        builder.markBreak();
        i = skipDefCommandArgs(source, i);
        continue;
      }

      if (NEWCOMMAND_COMMANDS.has(cmdName)) {
        builder.markBreak();
        i = skipNewCommandArgs(source, i);
        continue;
      }

      // Citation commands (\cite, \cites, \Cite, \Citep, \citeyearpar, \citenum, biblatex family)
      if (CITE_COMMAND_RE.test(cmdName)) {
        builder.markBreak();
        if (cmdName.endsWith("cites") || cmdName.endsWith("Cites")) {
          i = skipMulticiteArgs(source, i);
        } else {
          i = skipCommandArgs(source, i, 1);
        }
        continue;
      }

      // Non-prose commands whose arguments should be skipped
      if (Object.hasOwn(NON_PROSE_COMMANDS, cmdName)) {
        builder.markBreak();
        const argCount = NON_PROSE_COMMANDS[cmdName] ?? 0;
        i = skipCommandArgs(source, i, argCount, URL_ARG_COMMANDS.has(cmdName));
        continue;
      }

      // Commands that skip N non-prose brace args then have a prose brace arg (e.g. \href, \textcolor, \newacronym)
      if (Object.hasOwn(SKIP_THEN_PROSE_COMMANDS, cmdName)) {
        builder.markBreak();
        const skipCount = SKIP_THEN_PROSE_COMMANDS[cmdName] ?? 0;
        i = skipCommandArgs(source, i, skipCount, cmdName === "href");
        if (INLINE_FORMATTING_COMMANDS.has(cmdName)) {
          const argStart = skipWhitespaceAndComments(source, i);
          if (source[argStart] === "{") {
            const groupEnd = skipBalancedGroup(source, argStart, "{", "}");
            if (groupEnd > argStart + 1 && source[groupEnd - 1] === "}") {
              scanLatexProseRange(source, argStart + 1, Math.min(groupEnd - 1, to), builder);
              i = groupEnd;
              continue;
            }
          }
        }
        continue;
      }

      // Inline formatting commands whose prose `{...}` group can be glued to adjacent letters (`\textit{cat}s`, `un\textbf{believ}able`)
      if (INLINE_FORMATTING_COMMANDS.has(cmdName)) {
        if (source[i] === "*") i++;
        const argStart = skipHorizontalSpaces(source, i);
        if (source[argStart] === "{") {
          const groupEnd = skipBalancedGroup(source, argStart, "{", "}");
          if (groupEnd > argStart + 1 && source[groupEnd - 1] === "}") {
            scanLatexProseRange(source, argStart + 1, Math.min(groupEnd - 1, to), builder);
            i = groupEnd;
            continue;
          }
        }
        builder.markBreak();
        continue;
      }

      // Default command (e.g. \section, \caption, \footnote):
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

    // Brace-wrapped accent macro starting a word (e.g. {\"U}ber)
    if (ch === "{" && parseBraceAccentMacro(source, i) !== null) {
      i = consumeWordToken(source, i, to, builder);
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

    // Bare email addresses in prose (e.g. alice@example.com)
    const emailEnd = matchEmailEnd(source, i, to, false);
    if (emailEnd !== -1) {
      builder.markBreak();
      i = emailEnd;
      continue;
    }

    // Word token: handles inline/brace-wrapped LaTeX accent macros (`caf\'e`, `Schr{\"o}dinger`, `Erd{\H o}s`)
    // and skips discretionary hyphens / code-like identifiers with `_` or digits (`algo\-rithm`, `fig_1`, `v2`)
    if (isWordChar(ch)) {
      i = consumeWordToken(source, i, to, builder);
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
  const cache = options.cache;
  const versionKey = cache
    ? cache.prepareForRun("latex", source, options.version, options.firstEditedLine)
    : 0;

  let beginDocEnd = -1;
  let beginDocLine = 1;
  if (cache) {
    const beginState = cache.getBeginDocState();
    if (beginState.known) {
      beginDocEnd = beginState.end;
      beginDocLine = beginState.line;
    } else {
      const found = findBeginDocumentEnd(source, beginState.scanFromOffset);
      if (found !== -1) {
        beginDocEnd = found;
        beginDocLine = countNewlines(source, 0, found) + 1;
        cache.setBeginDocFound(found, beginDocLine);
      } else {
        cache.setBeginDocMissing();
      }
    }
  } else {
    beginDocEnd = findBeginDocumentEnd(source);
  }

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
      let scanFrom = beginDocEnd;
      let scanLine = beginDocLine;
      let tracker: LatexCheckpointTracker | undefined;
      if (cache) {
        const cp = cache.findNearestCheckpoint(startOffset, beginDocEnd);
        if (cp && cp.kind === "latex") {
          scanFrom = cp.offset;
          scanLine = cp.line;
        } else if (beginDocLine === 1) {
          scanLine = countNewlines(source, 0, beginDocEnd) + 1;
        }
        cache.setLastResumeInfo(scanFrom, scanLine);
        tracker = {
          nextCheckpointLine: scanLine + CHECKPOINT_LINE_INTERVAL,
          lastLinePos: scanFrom,
          currentLine: scanLine,
          record: (line, offset) => cache.recordLatexCheckpoint(versionKey, line, offset),
        };
      }
      scanLatexProseRange(source, scanFrom, endOffset, builder, tracker);
    } else if (cache) {
      cache.setLastResumeInfo(0, 1);
    }
  } else {
    // No \begin{document}: treat entire file (e.g. \input chapter) as document body
    let scanFrom = 0;
    let scanLine = 1;
    let tracker: LatexCheckpointTracker | undefined;
    if (cache) {
      const cp = cache.findNearestCheckpoint(startOffset, 0);
      if (cp && cp.kind === "latex") {
        scanFrom = cp.offset;
        scanLine = cp.line;
      }
      cache.setLastResumeInfo(scanFrom, scanLine);
      tracker = {
        nextCheckpointLine: scanLine + CHECKPOINT_LINE_INTERVAL,
        lastLinePos: scanFrom,
        currentLine: scanLine,
        record: (line, offset) => cache.recordLatexCheckpoint(versionKey, line, offset),
      };
    }
    scanLatexProseRange(source, scanFrom, endOffset, builder, tracker);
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
  const cache = options.cache;
  const versionKey = cache
    ? cache.prepareForRun("plain", source, options.version, options.firstEditedLine)
    : 0;

  let i = 0;
  let inFence = false;
  let currentLine = 1;
  let lastLinePos = 0;
  let nextCheckpointLine = 1 + CHECKPOINT_LINE_INTERVAL;

  if (cache) {
    const cp = cache.findNearestCheckpoint(startOffset, 0);
    if (cp && cp.kind === "plain") {
      i = cp.offset;
      inFence = cp.inFence;
      currentLine = cp.line;
      lastLinePos = cp.offset;
      nextCheckpointLine = cp.line + CHECKPOINT_LINE_INTERVAL;
    }
    cache.setLastResumeInfo(i, currentLine);
  }

  while (i < endOffset && !builder.isFull) {
    const atLineStart = i === 0 || source[i - 1] === "\n";
    if (atLineStart && cache && i - lastLinePos >= 200) {
      currentLine += countNewlines(source, lastLinePos, i);
      lastLinePos = i;
      if (currentLine >= nextCheckpointLine) {
        cache.recordPlainCheckpoint(versionKey, currentLine, i, inFence);
        nextCheckpointLine = currentLine + CHECKPOINT_LINE_INTERVAL;
      }
    }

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

    const emailEnd =
      i === 0 || !isEmailLocalChar(source[i - 1] ?? "", true)
        ? matchEmailEnd(source, i, endOffset, true)
        : -1;
    if (emailEnd !== -1) {
      builder.markBreak();
      i = emailEnd;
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
      if (
        isAsciiAlnum(c) &&
        (i === 0 || !isEmailLocalChar(source[i - 1] ?? "", true)) &&
        matchEmailEnd(source, i, endOffset, true) !== -1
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
  let startIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = payload.segments[mid];
    if (!seg) break;
    if (checkStart < seg.checkStart) {
      hi = mid - 1;
    } else if (checkStart >= seg.checkEnd) {
      lo = mid + 1;
    } else {
      startIdx = mid;
      break;
    }
  }
  if (startIdx === -1) return null;

  const startSeg = payload.segments[startIdx];
  if (!startSeg) return null;

  let endIdx = startIdx;
  while (endIdx < payload.segments.length) {
    const seg = payload.segments[endIdx];
    if (!seg) return null;
    if (checkEnd <= seg.checkEnd) {
      break;
    }
    const nextSeg = payload.segments[endIdx + 1];
    if (!nextSeg || seg.checkEnd !== nextSeg.checkStart) {
      return null;
    }
    endIdx++;
  }

  const endSeg = payload.segments[endIdx];
  if (!endSeg || checkEnd > endSeg.checkEnd) return null;

  const startIsOneToOne =
    startSeg.origEnd - startSeg.origStart === startSeg.checkEnd - startSeg.checkStart;
  const endIsOneToOne = endSeg.origEnd - endSeg.origStart === endSeg.checkEnd - endSeg.checkStart;

  const origStart = startIsOneToOne
    ? startSeg.origStart + (checkStart - startSeg.checkStart)
    : startSeg.origStart;
  const origEnd = endIsOneToOne
    ? endSeg.origStart + (checkEnd - endSeg.checkStart)
    : endSeg.origEnd;

  return { start: origStart, end: origEnd };
}
