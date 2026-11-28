"use client";

import type { Monaco } from "@monaco-editor/react";
import { invoke } from "@tauri-apps/api/core";
import type { editor, IDisposable, IRange, languages } from "monaco-editor";
import {
  extractLatexProse,
  extractPlainProse,
  mapCheckRangeToSource,
  type SpellcheckPayload,
  SpellcheckTokenizerCache,
} from "@/lib/latex/spellcheck-tokenizer";

export interface SpellcheckMisspelling {
  start: number;
  end: number;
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

export interface StoredMisspelling {
  word: string;
  queryWord?: string;
  suggestions?: string[];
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

// Module-level store shared across Monaco instances so split panes stay in sync.
// Keyed by model URI and marker message; invalidated as soon as the model changes.
const modelMisspellings = new Map<string, Map<string, StoredMisspelling>>();
const modelDocumentIds = new Map<string, string>();
const activeControllers = new Set<{
  documentId: string;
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
  documentId: string | null = null,
): Promise<SpellcheckResponse> {
  if (!isTauriRuntime() || backendSupported === false) {
    return { supported: false, misspellings: [] };
  }
  try {
    const response = await invoke<SpellcheckResponse>("spellcheck_text", {
      text,
      language,
      documentId,
    });
    backendSupported = response.supported;
    return response;
  } catch {
    return { supported: false, misspellings: [] };
  }
}

export async function spellcheckSuggestions(
  word: string,
  language: string | null = null,
  documentId: string | null = null,
): Promise<string[]> {
  if (!isTauriRuntime() || backendSupported === false) {
    return [];
  }
  try {
    const suggestions = await invoke<string[]>("spellcheck_suggestions", {
      word,
      language,
      documentId,
    });
    return Array.isArray(suggestions) ? suggestions : [];
  } catch {
    return [];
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

export async function spellcheckIgnoreWord(
  word: string,
  documentId: string | null = null,
): Promise<void> {
  if (!isTauriRuntime() || backendSupported === false) return;
  try {
    await invoke("spellcheck_ignore_word", { word, documentId });
  } catch {
    // Ignore errors when spellcheck backend is unavailable
  }
}

function notifyWordAccepted(word: string, documentId?: string) {
  for (const controller of activeControllers) {
    if (documentId !== undefined && controller.documentId !== documentId) continue;
    controller.removeWord(word);
  }
}

export function buildSpellcheckCodeActions(
  model: Pick<editor.ITextModel, "uri" | "getVersionId" | "getValueInRange">,
  matchingMarkers: readonly editor.IMarkerData[],
  stored: ReadonlyMap<string, StoredMisspelling>,
  documentId: string | null,
): languages.CodeAction[] {
  const actions: languages.CodeAction[] = [];

  for (const marker of matchingMarkers) {
    const entry = stored.get(marker.message);
    if (!entry) continue;

    const markerRange: IRange = {
      startLineNumber: marker.startLineNumber,
      startColumn: marker.startColumn,
      endLineNumber: marker.endLineNumber,
      endColumn: marker.endColumn,
    };

    if (model.getValueInRange(markerRange) !== entry.word) continue;

    (entry.suggestions ?? []).forEach((suggestion, index) => {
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
      title: `Learn "${entry.word}" (add to macOS dictionary)`,
      kind: "quickfix",
      diagnostics: [marker],
      command: {
        id: LEARN_WORD_COMMAND,
        title: `Learn "${entry.word}" (add to macOS dictionary)`,
        tooltip: "Adds this word to the macOS system dictionary",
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
        tooltip: "Ignores this word for the current document during this session",
        arguments: [entry.word, documentId],
      },
    });
  }

  return actions;
}

export type FetchSpellcheckSuggestions = (
  word: string,
  language: string | null,
  documentId: string | null,
) => Promise<string[]>;

export async function resolveSpellcheckCodeActions(
  model: Pick<editor.ITextModel, "uri" | "getVersionId" | "getValueInRange">,
  matchingMarkers: readonly editor.IMarkerData[],
  stored: ReadonlyMap<string, StoredMisspelling>,
  documentId: string | null,
  fetchSuggestions: FetchSpellcheckSuggestions = spellcheckSuggestions,
  isCancelled?: () => boolean,
): Promise<languages.CodeAction[]> {
  const missingByLookup = new Map<string, StoredMisspelling[]>();
  let hasValidMarker = false;

  for (const marker of matchingMarkers) {
    const entry = stored.get(marker.message);
    if (!entry) continue;

    const markerRange: IRange = {
      startLineNumber: marker.startLineNumber,
      startColumn: marker.startColumn,
      endLineNumber: marker.endLineNumber,
      endColumn: marker.endColumn,
    };
    if (model.getValueInRange(markerRange) !== entry.word) continue;

    hasValidMarker = true;
    if (entry.suggestions !== undefined) continue;

    const lookupWord = entry.queryWord ?? entry.word;
    const list = missingByLookup.get(lookupWord);
    if (list) {
      list.push(entry);
    } else {
      missingByLookup.set(lookupWord, [entry]);
    }
  }

  if (!hasValidMarker || isCancelled?.()) {
    return [];
  }

  if (missingByLookup.size > 0) {
    await Promise.all(
      Array.from(missingByLookup.entries(), async ([lookupWord, entries]) => {
        const suggestions = await fetchSuggestions(lookupWord, null, documentId);
        if (isCancelled?.()) return;
        for (const entry of entries) {
          entry.suggestions = suggestions;
        }
      }),
    );
    if (isCancelled?.()) {
      return [];
    }
  }

  return buildSpellcheckCodeActions(model, matchingMarkers, stored, documentId);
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

  monaco.editor.registerCommand(
    IGNORE_WORD_COMMAND,
    (_accessor: unknown, word?: unknown, documentId?: unknown) => {
      if (typeof word !== "string" || !word.trim()) return;
      const docKey = typeof documentId === "string" && documentId.trim() ? documentId : null;
      notifyWordAccepted(word, docKey ?? undefined);
      void spellcheckIgnoreWord(word, docKey).then(() => {
        for (const controller of activeControllers) {
          if (docKey !== null && controller.documentId !== docKey) continue;
          controller.recheckNow();
        }
      });
    },
  );

  const provideCodeActions: languages.CodeActionProvider["provideCodeActions"] = async (
    model,
    range,
    context,
    token,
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

    if (matchingMarkers.length === 0) {
      return { actions: [], dispose: () => {} };
    }

    const documentId = modelDocumentIds.get(uriKey) ?? uriKey;
    const actions = await resolveSpellcheckCodeActions(
      model,
      matchingMarkers,
      stored,
      documentId,
      spellcheckSuggestions,
      () => token.isCancellationRequested || model.isDisposed(),
    );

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

export function computeCheckedEndLine(
  payload: Pick<SpellcheckPayload, "segments" | "truncated">,
  bufferedEnd: number,
  lineCount: number,
  fallbackLine: number,
  getLineAtOffset: (offset: number) => number,
): number {
  const maxCoverageLine = Math.min(bufferedEnd, lineCount);
  if (!payload.truncated) {
    return maxCoverageLine;
  }
  const lastOrigEnd = payload.segments.at(-1)?.origEnd;
  return lastOrigEnd !== undefined ? getLineAtOffset(lastOrigEnd) : fallbackLine;
}

export function filterMarkersOutsideEditedChanges<
  T extends Pick<editor.IMarkerData, "startLineNumber" | "endLineNumber">,
>(
  markers: readonly T[],
  changes: readonly Pick<editor.IModelContentChange, "range" | "text">[],
): T[] {
  const editedSpans = changes.map((change) => {
    let newlines = 0;
    for (let i = 0; i < change.text.length; i++) {
      if (change.text.charCodeAt(i) === 10) newlines++;
    }
    return {
      startLine: change.range.startLineNumber,
      endLine: change.range.startLineNumber + newlines,
    };
  });

  return markers.filter(
    (marker) =>
      !editedSpans.some(
        (span) => marker.endLineNumber >= span.startLine && marker.startLineNumber <= span.endLine,
      ),
  );
}

export function clearModelSpellcheckMarkers(monaco: Monaco, model: editor.ITextModel | null) {
  if (!model) return;
  const uriKey = model.uri.toString();
  modelMisspellings.delete(uriKey);
  modelDocumentIds.delete(uriKey);
  monaco.editor.setModelMarkers(model, SPELLCHECK_OWNER, []);
}

export function attachMonacoSpellcheck(
  monaco: Monaco,
  ed: editor.IStandaloneCodeEditor,
  language: string,
  documentId: string | null = null,
): IDisposable {
  ensureSpellcheckProviders(monaco);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let requestSeq = 0;
  let lastCheckedVersion = -1;
  let lastCheckedStartLine = -1;
  let lastCheckedEndLine = -1;
  let cachedSourceVersion = -1;
  let cachedSource = "";
  const tokenizerCache = new SpellcheckTokenizerCache();

  const resolveDocumentId = (model: editor.ITextModel) => documentId || model.uri.toString();
  const initialModel = ed.getModel();
  let lastModelUri = initialModel ? initialModel.uri.toString() : "";
  const controllerDocId = documentId || (initialModel ? initialModel.uri.toString() : "default");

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

    const uriKey = model.uri.toString();
    if (uriKey !== lastModelUri) {
      tokenizerCache.clear();
      lastModelUri = uriKey;
    }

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

    const startOffset = model.getOffsetAt({ lineNumber: band.visibleStart, column: 1 });
    const endOffset = model.getOffsetAt({
      lineNumber: band.bufferedEnd,
      column: model.getLineMaxColumn(band.bufferedEnd),
    });

    if (cachedSourceVersion !== version) {
      cachedSource = model.getValue();
      cachedSourceVersion = version;
    }
    const source = cachedSource;
    const payload: SpellcheckPayload =
      language === "latex"
        ? extractLatexProse(source, {
            startOffset,
            endOffset,
            maxChars: MAX_CHECK_CHARS,
            cache: tokenizerCache,
            version,
          })
        : extractPlainProse(source, {
            startOffset,
            endOffset,
            maxChars: MAX_CHECK_CHARS,
            cache: tokenizerCache,
            version,
          });

    const seq = ++requestSeq;
    const docId = resolveDocumentId(model);

    if (!payload.text.trim()) {
      lastCheckedVersion = version;
      lastCheckedStartLine = band.visibleStart;
      lastCheckedEndLine = computeCheckedEndLine(
        payload,
        band.bufferedEnd,
        model.getLineCount(),
        band.visibleStart,
        (offset) => model.getPositionAt(offset).lineNumber,
      );
      clearModelSpellcheckMarkers(monaco, model);
      return;
    }

    const response = await spellcheckText(payload.text, null, docId);
    if (disposed || seq !== requestSeq) return;
    if (model.isDisposed() || model.getVersionId() !== version) return;

    if (!response.supported) {
      clearModelSpellcheckMarkers(monaco, model);
      return;
    }

    lastCheckedVersion = version;
    lastCheckedStartLine = band.visibleStart;
    lastCheckedEndLine = computeCheckedEndLine(
      payload,
      band.bufferedEnd,
      model.getLineCount(),
      band.visibleStart,
      (offset) => model.getPositionAt(offset).lineNumber,
    );

    const entries = new Map<string, StoredMisspelling>();
    const markers: editor.IMarkerData[] = [];

    for (const item of response.misspellings) {
      const mapped = mapCheckRangeToSource(payload, item.start, item.end);
      if (!mapped) continue;

      const word = source.slice(mapped.start, mapped.end);
      if (!word.trim()) continue;
      const queryWord = payload.text.slice(item.start, item.end).trim() || word;

      const startPos = model.getPositionAt(mapped.start);
      const endPos = model.getPositionAt(mapped.end);
      const message = `"${word}" may be misspelled`;
      const marker: editor.IMarkerData = {
        startLineNumber: startPos.lineNumber,
        startColumn: startPos.column,
        endLineNumber: endPos.lineNumber,
        endColumn: endPos.column,
        message,
        severity: monaco.MarkerSeverity.Warning,
        source: "Spellcheck",
      };

      markers.push(marker);
      entries.set(message, {
        word,
        queryWord: queryWord !== word ? queryWord : undefined,
      });
    }

    modelDocumentIds.set(uriKey, docId);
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
    documentId: controllerDocId,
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
        .filter((m: editor.IMarker) => stored.has(m.message));
      monaco.editor.setModelMarkers(model, SPELLCHECK_OWNER, remaining);
    },
    recheckNow: () => {
      scheduleCheck(100, true);
    },
  };

  activeControllers.add(controller);

  const contentSub = ed.onDidChangeModelContent((event) => {
    lastCheckedVersion = -1;
    requestSeq++;
    const model = ed.getModel();
    if (event.isFlush || event.changes.length === 0) {
      tokenizerCache.clear();
      clearModelSpellcheckMarkers(monaco, model);
    } else {
      const firstEditedLine = event.changes.reduce(
        (minLine, change) => Math.min(minLine, change.range.startLineNumber),
        Number.POSITIVE_INFINITY,
      );
      tokenizerCache.invalidateFromLine(firstEditedLine, model?.getVersionId());

      if (model && !model.isDisposed()) {
        const existing = monaco.editor.getModelMarkers({
          owner: SPELLCHECK_OWNER,
          resource: model.uri,
        });
        if (existing.length > 0) {
          const remaining = filterMarkersOutsideEditedChanges(existing, event.changes);
          if (remaining.length !== existing.length) {
            monaco.editor.setModelMarkers(model, SPELLCHECK_OWNER, remaining);
          }
        }
      }
    }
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
      tokenizerCache.clear();
      cachedSource = "";
      clearModelSpellcheckMarkers(monaco, ed.getModel());
    },
  };
}
