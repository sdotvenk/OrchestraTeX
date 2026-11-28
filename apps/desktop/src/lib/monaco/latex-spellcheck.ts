"use client";

import type { Monaco } from "@monaco-editor/react";
import { invoke } from "@tauri-apps/api/core";
import type { editor, IDisposable, IRange, languages } from "monaco-editor";
import {
  extractLatexProse,
  extractPlainProse,
  mapCheckRangeToSource,
  type SpellcheckPayload,
} from "@/lib/latex/spellcheck-tokenizer";

export interface SpellcheckMisspelling {
  start: number;
  end: number;
  suggestions: string[];
}

export interface SpellcheckResponse {
  supported: boolean;
  misspellings: SpellcheckMisspelling[];
}

const SPELLCHECK_OWNER = "spellcheck";
const LEARN_WORD_COMMAND = "orchestratex.spellcheck.learnWord";
const IGNORE_WORD_COMMAND = "orchestratex.spellcheck.ignoreWord";

const EDIT_DEBOUNCE_MS = 400;
const SCROLL_DEBOUNCE_MS = 250;
const VISIBLE_LINE_BUFFER = 40;
const MAX_CHECK_CHARS = 16_000;

interface StoredMisspelling {
  word: string;
  suggestions: string[];
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

function markerKey(range: {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}): string {
  return `${range.startLineNumber}:${range.startColumn}:${range.endLineNumber}:${range.endColumn}`;
}

function rangesOverlap(a: IRange, b: IRange): boolean {
  if (a.endLineNumber < b.startLineNumber || b.endLineNumber < a.startLineNumber) {
    return false;
  }
  if (a.endLineNumber === b.startLineNumber && a.endColumn < b.startColumn) {
    return false;
  }
  if (b.endLineNumber === a.startLineNumber && b.endColumn < a.startColumn) {
    return false;
  }
  return true;
}

// Module-level store shared across Monaco instances so split panes stay in sync
const modelMisspellings = new Map<string, Map<string, StoredMisspelling>>();
const activeControllers = new Set<{
  removeWord: (word: string) => void;
  recheckNow: () => void;
}>();
let providersRegistered = false;
let backendSupported: boolean | null = null;

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function spellcheckText(
  text: string,
  language: string | null = null,
): Promise<SpellcheckResponse> {
  if (!isTauriRuntime() || backendSupported === false) {
    return { supported: false, misspellings: [] };
  }
  try {
    const response = await invoke<SpellcheckResponse>("spellcheck_text", { text, language });
    backendSupported = response.supported;
    return response;
  } catch {
    return { supported: false, misspellings: [] };
  }
}

export async function spellcheckLearnWord(word: string): Promise<void> {
  if (!isTauriRuntime() || backendSupported === false) return;
  try {
    await invoke("spellcheck_learn_word", { word });
  } catch {
    // Ignore errors when spellcheck backend is unavailable
  }
}

export async function spellcheckIgnoreWord(word: string): Promise<void> {
  if (!isTauriRuntime() || backendSupported === false) return;
  try {
    await invoke("spellcheck_ignore_word", { word });
  } catch {
    // Ignore errors when spellcheck backend is unavailable
  }
}

function notifyWordAccepted(word: string) {
  for (const controller of activeControllers) {
    controller.removeWord(word);
  }
}

function ensureSpellcheckProviders(monaco: Monaco) {
  if (providersRegistered) return;
  providersRegistered = true;

  monaco.editor.registerCommand(LEARN_WORD_COMMAND, (_accessor: unknown, word?: unknown) => {
    if (typeof word !== "string" || !word.trim()) return;
    notifyWordAccepted(word);
    void spellcheckLearnWord(word).then(() => {
      for (const controller of activeControllers) {
        controller.recheckNow();
      }
    });
  });

  monaco.editor.registerCommand(IGNORE_WORD_COMMAND, (_accessor: unknown, word?: unknown) => {
    if (typeof word !== "string" || !word.trim()) return;
    notifyWordAccepted(word);
    void spellcheckIgnoreWord(word).then(() => {
      for (const controller of activeControllers) {
        controller.recheckNow();
      }
    });
  });

  const provideCodeActions: languages.CodeActionProvider["provideCodeActions"] = (
    model,
    range,
    context,
  ) => {
    const uriKey = model.uri.toString();
    const stored = modelMisspellings.get(uriKey);
    if (!stored || stored.size === 0) {
      return { actions: [], dispose: () => {} };
    }

    const spellMarkers = context.markers.filter((m) => m.source === "Spellcheck");
    const matchingMarkers: editor.IMarkerData[] =
      spellMarkers.length > 0
        ? spellMarkers
        : monaco.editor
            .getModelMarkers({ owner: SPELLCHECK_OWNER, resource: model.uri })
            .filter((m: editor.IMarker) => rangesOverlap(m, range));

    const actions: languages.CodeAction[] = [];

    for (const marker of matchingMarkers) {
      const entry = stored.get(markerKey(marker));
      if (!entry) continue;

      const markerRange: IRange = {
        startLineNumber: marker.startLineNumber,
        startColumn: marker.startColumn,
        endLineNumber: marker.endLineNumber,
        endColumn: marker.endColumn,
      };

      entry.suggestions.forEach((suggestion, index) => {
        actions.push({
          title: `Replace with "${suggestion}"`,
          kind: "quickfix",
          diagnostics: [marker],
          isPreferred: index === 0,
          edit: {
            edits: [
              {
                resource: model.uri,
                textEdit: { range: markerRange, text: suggestion },
                versionId: model.getVersionId(),
              },
            ],
          },
        });
      });

      actions.push({
        title: `Learn "${entry.word}"`,
        kind: "quickfix",
        diagnostics: [marker],
        command: {
          id: LEARN_WORD_COMMAND,
          title: `Learn "${entry.word}"`,
          arguments: [entry.word],
        },
      });

      actions.push({
        title: `Ignore "${entry.word}"`,
        kind: "quickfix",
        diagnostics: [marker],
        command: {
          id: IGNORE_WORD_COMMAND,
          title: `Ignore "${entry.word}"`,
          arguments: [entry.word],
        },
      });
    }

    return { actions, dispose: () => {} };
  };

  for (const lang of ["latex", "markdown", "plaintext"]) {
    monaco.languages.registerCodeActionProvider(lang, {
      providedCodeActionKinds: ["quickfix"],
      provideCodeActions,
    });
  }
}

export function isSpellcheckLanguage(language: string): boolean {
  return language === "latex" || language === "markdown" || language === "plaintext";
}

export function clearModelSpellcheckMarkers(monaco: Monaco, model: editor.ITextModel | null) {
  if (!model) return;
  modelMisspellings.delete(model.uri.toString());
  monaco.editor.setModelMarkers(model, SPELLCHECK_OWNER, []);
}

export function attachMonacoSpellcheck(
  monaco: Monaco,
  ed: editor.IStandaloneCodeEditor,
  language: string,
): IDisposable {
  ensureSpellcheckProviders(monaco);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let requestSeq = 0;
  let lastCheckedVersion = -1;
  let lastCheckedStartLine = -1;
  let lastCheckedEndLine = -1;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const getVisibleBand = (model: editor.ITextModel) => {
    const lineCount = model.getLineCount();
    const visibleRanges = ed.getVisibleRanges();
    let minLine = 1;
    let maxLine = Math.min(lineCount, 120);
    if (visibleRanges.length > 0) {
      minLine = visibleRanges.reduce((acc, r) => Math.min(acc, r.startLineNumber), lineCount);
      maxLine = visibleRanges.reduce((acc, r) => Math.max(acc, r.endLineNumber), 1);
    }
    return {
      visibleStart: minLine,
      visibleEnd: maxLine,
      bufferedStart: Math.max(1, minLine - VISIBLE_LINE_BUFFER),
      bufferedEnd: Math.min(lineCount, maxLine + VISIBLE_LINE_BUFFER),
    };
  };

  const runCheck = async (force = false) => {
    if (disposed || backendSupported === false) return;
    const model = ed.getModel();
    if (!model || model.isDisposed()) return;

    const version = model.getVersionId();
    const band = getVisibleBand(model);

    if (
      !force &&
      version === lastCheckedVersion &&
      band.visibleStart >= lastCheckedStartLine &&
      band.visibleEnd <= lastCheckedEndLine
    ) {
      return;
    }

    const startOffset = model.getOffsetAt({ lineNumber: band.bufferedStart, column: 1 });
    const endOffset = model.getOffsetAt({
      lineNumber: band.bufferedEnd,
      column: model.getLineMaxColumn(band.bufferedEnd),
    });

    const source = model.getValue();
    const payload: SpellcheckPayload =
      language === "latex"
        ? extractLatexProse(source, { startOffset, endOffset, maxChars: MAX_CHECK_CHARS })
        : extractPlainProse(source, { startOffset, endOffset, maxChars: MAX_CHECK_CHARS });

    const seq = ++requestSeq;

    if (!payload.text.trim()) {
      lastCheckedVersion = version;
      lastCheckedStartLine = band.bufferedStart;
      lastCheckedEndLine = band.bufferedEnd;
      clearModelSpellcheckMarkers(monaco, model);
      return;
    }

    const response = await spellcheckText(payload.text, null);
    if (disposed || seq !== requestSeq) return;
    if (model.isDisposed() || model.getVersionId() !== version) return;

    if (!response.supported) {
      clearModelSpellcheckMarkers(monaco, model);
      return;
    }

    lastCheckedVersion = version;
    lastCheckedStartLine = band.bufferedStart;
    lastCheckedEndLine = band.bufferedEnd;

    const uriKey = model.uri.toString();
    const entries = new Map<string, StoredMisspelling>();
    const markers: editor.IMarkerData[] = [];

    for (const item of response.misspellings) {
      const mapped = mapCheckRangeToSource(payload, item.start, item.end);
      if (!mapped) continue;

      const word = source.slice(mapped.start, mapped.end);
      if (!word.trim()) continue;

      const startPos = model.getPositionAt(mapped.start);
      const endPos = model.getPositionAt(mapped.end);
      const marker: editor.IMarkerData = {
        startLineNumber: startPos.lineNumber,
        startColumn: startPos.column,
        endLineNumber: endPos.lineNumber,
        endColumn: endPos.column,
        message:
          item.suggestions.length > 0
            ? `"${word}" may be misspelled. Suggestions: ${item.suggestions.slice(0, 3).join(", ")}`
            : `"${word}" may be misspelled`,
        severity: monaco.MarkerSeverity.Info,
        source: "Spellcheck",
      };

      markers.push(marker);
      entries.set(markerKey(marker), {
        word,
        suggestions: item.suggestions,
        startLineNumber: marker.startLineNumber,
        startColumn: marker.startColumn,
        endLineNumber: marker.endLineNumber,
        endColumn: marker.endColumn,
      });
    }

    modelMisspellings.set(uriKey, entries);
    monaco.editor.setModelMarkers(model, SPELLCHECK_OWNER, markers);
  };

  const scheduleCheck = (delayMs: number, force = false) => {
    if (disposed || backendSupported === false) return;
    cancelTimer();
    timer = setTimeout(() => {
      timer = null;
      void runCheck(force);
    }, delayMs);
  };

  const controller = {
    removeWord: (word: string) => {
      const model = ed.getModel();
      if (!model || model.isDisposed()) return;
      const uriKey = model.uri.toString();
      const stored = modelMisspellings.get(uriKey);
      if (!stored) return;

      const lower = word.toLowerCase();
      let removed = false;
      for (const [key, entry] of stored.entries()) {
        if (entry.word.toLowerCase() === lower) {
          stored.delete(key);
          removed = true;
        }
      }
      if (!removed) return;

      const remaining = monaco.editor
        .getModelMarkers({ owner: SPELLCHECK_OWNER, resource: model.uri })
        .filter((m: editor.IMarker) => stored.has(markerKey(m)));
      monaco.editor.setModelMarkers(model, SPELLCHECK_OWNER, remaining);
    },
    recheckNow: () => {
      scheduleCheck(100, true);
    },
  };

  activeControllers.add(controller);

  const contentSub = ed.onDidChangeModelContent(() => {
    lastCheckedVersion = -1;
    scheduleCheck(EDIT_DEBOUNCE_MS, true);
  });

  const scrollSub = ed.onDidScrollChange(() => {
    scheduleCheck(SCROLL_DEBOUNCE_MS, false);
  });

  // Initial check shortly after mount/file open
  scheduleCheck(150, true);

  return {
    dispose: () => {
      disposed = true;
      cancelTimer();
      contentSub.dispose();
      scrollSub.dispose();
      activeControllers.delete(controller);
      clearModelSpellcheckMarkers(monaco, ed.getModel());
    },
  };
}
