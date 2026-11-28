import type { editor } from "monaco-editor";
import { describe, expect, it, vi } from "vitest";
import {
  buildSpellcheckCodeActions,
  computeCheckedEndLine,
  filterMarkersOutsideEditedChanges,
  resolveSpellcheckCodeActions,
  type StoredMisspelling,
} from "./latex-spellcheck";

describe("buildSpellcheckCodeActions", () => {
  it("returns suggestion, learn, and ignore actions with model versionId when range text matches", () => {
    const message = '"quik" may be misspelled';
    const stored = new Map<string, StoredMisspelling>([
      [
        message,
        {
          word: "quik",
          suggestions: ["quick", "quill"],
        },
      ],
    ]);

    const marker: editor.IMarkerData = {
      startLineNumber: 3,
      startColumn: 5,
      endLineNumber: 3,
      endColumn: 9,
      message,
      severity: 2,
      source: "Spellcheck",
    };

    const fakeUri = { toString: () => "inmemory://model/1" } as editor.ITextModel["uri"];
    const actions = buildSpellcheckCodeActions(
      { uri: fakeUri, getVersionId: () => 42, getValueInRange: () => "quik" },
      [marker],
      stored,
      "/paper/main.tex",
    );

    expect(actions).toHaveLength(4);
    expect(actions[0]).toMatchObject({
      title: 'Replace with "quick"',
      kind: "quickfix",
      isPreferred: true,
      edit: {
        edits: [
          {
            resource: fakeUri,
            versionId: 42,
            textEdit: {
              range: {
                startLineNumber: 3,
                startColumn: 5,
                endLineNumber: 3,
                endColumn: 9,
              },
              text: "quick",
            },
          },
        ],
      },
    });
    expect(actions[1]).toMatchObject({
      title: 'Replace with "quill"',
      kind: "quickfix",
      isPreferred: false,
      edit: {
        edits: [{ versionId: 42, textEdit: { text: "quill" } }],
      },
    });
    expect(actions[2]).toMatchObject({
      title: 'Learn "quik" (add to macOS dictionary)',
      kind: "quickfix",
      command: { arguments: ["quik"] },
    });
    expect(actions[3]).toMatchObject({
      title: 'Ignore "quik"',
      kind: "quickfix",
      command: { arguments: ["quik", "/paper/main.tex"] },
    });
  });

  it("rejects stale markers when an edit leaves different text at the old range", () => {
    const message = '"quik" may be misspelled';
    const stored = new Map<string, StoredMisspelling>([
      [
        message,
        {
          word: "quik",
          suggestions: ["quick", "quill"],
        },
      ],
    ]);

    // An edit before the marker moved the misspelling but left its old range on different text.
    const shiftedMarker: editor.IMarkerData = {
      startLineNumber: 9,
      startColumn: 14,
      endLineNumber: 9,
      endColumn: 18,
      message,
      severity: 2,
      source: "Spellcheck",
    };

    const fakeUri = { toString: () => "inmemory://model/1" } as editor.ITextModel["uri"];
    const actions = buildSpellcheckCodeActions(
      { uri: fakeUri, getVersionId: () => 7, getValueInRange: () => "else" },
      [shiftedMarker],
      stored,
      "/paper/main.tex",
    );

    expect(actions).toEqual([]);
  });
});

describe("resolveSpellcheckCodeActions", () => {
  const fakeUri = { toString: () => "inmemory://model/2" } as editor.ITextModel["uri"];

  it("lazily fetches and caches suggestions when the quick-fix menu opens", async () => {
    const message = '"quik" may be misspelled';
    const stored = new Map<string, StoredMisspelling>([[message, { word: "quik" }]]);
    const marker: editor.IMarkerData = {
      startLineNumber: 2,
      startColumn: 5,
      endLineNumber: 2,
      endColumn: 9,
      message,
      severity: 2,
      source: "Spellcheck",
    };
    const model = { uri: fakeUri, getVersionId: () => 3, getValueInRange: () => "quik" };
    const fetchSuggestions = vi.fn(async () => ["quick", "quill"]);

    const first = await resolveSpellcheckCodeActions(
      model,
      [marker],
      stored,
      "/paper/main.tex",
      fetchSuggestions,
    );
    expect(fetchSuggestions).toHaveBeenCalledTimes(1);
    expect(fetchSuggestions).toHaveBeenCalledWith("quik", null, "/paper/main.tex");
    expect(first.map((a) => a.title)).toEqual([
      'Replace with "quick"',
      'Replace with "quill"',
      'Learn "quik" (add to macOS dictionary)',
      'Ignore "quik"',
    ]);

    // Second quick-fix request for the same entry reuses cached suggestions without IPC.
    const second = await resolveSpellcheckCodeActions(
      model,
      [marker],
      stored,
      "/paper/main.tex",
      fetchSuggestions,
    );
    expect(fetchSuggestions).toHaveBeenCalledTimes(1);
    expect(second).toHaveLength(4);
  });

  it("uses normalized queryWord for lookup while keeping original word for edits and commands", async () => {
    const sourceWord = 'Schr{\\"o}dingr';
    const message = `"${sourceWord}" may be misspelled`;
    const stored = new Map<string, StoredMisspelling>([
      [message, { word: sourceWord, queryWord: "Schrödingr" }],
    ]);
    const marker: editor.IMarkerData = {
      startLineNumber: 4,
      startColumn: 1,
      endLineNumber: 4,
      endColumn: 1 + sourceWord.length,
      message,
      severity: 2,
      source: "Spellcheck",
    };
    const model = { uri: fakeUri, getVersionId: () => 1, getValueInRange: () => sourceWord };
    const fetchSuggestions = vi.fn(async () => ["Schrödinger"]);

    const actions = await resolveSpellcheckCodeActions(
      model,
      [marker],
      stored,
      "/paper/main.tex",
      fetchSuggestions,
    );

    expect(fetchSuggestions).toHaveBeenCalledWith("Schrödingr", null, "/paper/main.tex");
    expect(actions[0]?.edit?.edits[0]).toMatchObject({
      textEdit: { text: "Schrödinger" },
    });
    expect(actions[1]?.title).toBe(`Learn "${sourceWord}" (add to macOS dictionary)`);
  });

  it("does not invoke suggestions lookup for stale markers or cancelled tokens", async () => {
    const message = '"quik" may be misspelled';
    const stored = new Map<string, StoredMisspelling>([[message, { word: "quik" }]]);
    const marker: editor.IMarkerData = {
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 5,
      message,
      severity: 2,
      source: "Spellcheck",
    };
    const fetchSuggestions = vi.fn(async () => ["quick"]);

    const stale = await resolveSpellcheckCodeActions(
      { uri: fakeUri, getVersionId: () => 2, getValueInRange: () => "other" },
      [marker],
      stored,
      "/paper/main.tex",
      fetchSuggestions,
    );
    expect(stale).toEqual([]);
    expect(fetchSuggestions).not.toHaveBeenCalled();

    const cancelled = await resolveSpellcheckCodeActions(
      { uri: fakeUri, getVersionId: () => 2, getValueInRange: () => "quik" },
      [marker],
      stored,
      "/paper/main.tex",
      fetchSuggestions,
      () => true,
    );
    expect(cancelled).toEqual([]);
    expect(fetchSuggestions).not.toHaveBeenCalled();
  });
});

describe("filterMarkersOutsideEditedChanges", () => {
  it("clears markers on edited lines while preserving markers on untouched lines", () => {
    const markers: editor.IMarkerData[] = [
      {
        startLineNumber: 3,
        startColumn: 1,
        endLineNumber: 3,
        endColumn: 5,
        message: '"quik" may be misspelled',
        severity: 2,
        source: "Spellcheck",
      },
      {
        startLineNumber: 12,
        startColumn: 4,
        endLineNumber: 12,
        endColumn: 8,
        message: '"wrng" may be misspelled',
        severity: 2,
        source: "Spellcheck",
      },
      {
        startLineNumber: 25,
        startColumn: 2,
        endLineNumber: 25,
        endColumn: 7,
        message: '"foxx" may be misspelled',
        severity: 2,
        source: "Spellcheck",
      },
    ];

    const remaining = filterMarkersOutsideEditedChanges(markers, [
      {
        range: { startLineNumber: 12, startColumn: 4, endLineNumber: 12, endColumn: 8 },
        text: "wrong",
      },
    ]);

    expect(remaining.map((m) => m.startLineNumber)).toEqual([3, 25]);
  });

  it("clears markers across newly inserted multi-line edits", () => {
    const markers: editor.IMarkerData[] = [
      {
        startLineNumber: 5,
        startColumn: 1,
        endLineNumber: 5,
        endColumn: 5,
        message: '"quik" may be misspelled',
        severity: 2,
        source: "Spellcheck",
      },
      {
        startLineNumber: 11,
        startColumn: 1,
        endLineNumber: 11,
        endColumn: 5,
        message: '"wrng" may be misspelled',
        severity: 2,
        source: "Spellcheck",
      },
      {
        startLineNumber: 20,
        startColumn: 1,
        endLineNumber: 20,
        endColumn: 5,
        message: '"foxx" may be misspelled',
        severity: 2,
        source: "Spellcheck",
      },
    ];

    const remaining = filterMarkersOutsideEditedChanges(markers, [
      {
        range: { startLineNumber: 10, startColumn: 1, endLineNumber: 10, endColumn: 1 },
        text: "line1\nline2\nline3",
      },
    ]);

    expect(remaining.map((m) => m.startLineNumber)).toEqual([5, 20]);
  });
});

describe("computeCheckedEndLine", () => {
  it("claims coverage through min(bufferedEnd, lineCount) when viewport ends in non-prose", () => {
    const endLine = computeCheckedEndLine(
      {
        segments: [{ origStart: 10, origEnd: 40, checkStart: 0, checkEnd: 30 }],
        truncated: false,
      },
      160,
      140,
      100,
      () => 105,
    );
    expect(endLine).toBe(140);
  });

  it("stops coverage at the last emitted span line when payload hits maxChars", () => {
    const endLine = computeCheckedEndLine(
      {
        segments: [{ origStart: 10, origEnd: 40, checkStart: 0, checkEnd: 30 }],
        truncated: true,
      },
      160,
      200,
      100,
      () => 122,
    );
    expect(endLine).toBe(122);
  });
});
