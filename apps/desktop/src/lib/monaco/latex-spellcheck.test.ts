import type { editor } from "monaco-editor";
import { describe, expect, it } from "vitest";
import { buildSpellcheckCodeActions, type StoredMisspelling } from "./latex-spellcheck";

describe("buildSpellcheckCodeActions", () => {
  it("rejects stale markers when an edit leaves different text at the old range", () => {
    const message = '"quik" may be misspelled. Suggestions: quick, quill';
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
