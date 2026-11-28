import type { editor } from "monaco-editor";
import { describe, expect, it } from "vitest";
import { buildSpellcheckCodeActions, type StoredMisspelling } from "./latex-spellcheck";

describe("buildSpellcheckCodeActions", () => {
  it("resolves quick fixes from marker data after edits shift line and column positions", () => {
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

    // Marker originally on line 2 was shifted to line 9, col 14..18 by edits above it.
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
      fakeUri,
      7,
      [shiftedMarker],
      stored,
      "/paper/main.tex",
    );

    expect(actions.map((action) => action.title)).toEqual([
      'Replace with "quick"',
      'Replace with "quill"',
      'Learn "quik" (add to macOS dictionary)',
      'Ignore "quik"',
    ]);

    expect(actions[0]?.edit?.edits[0]).toMatchObject({
      textEdit: {
        range: {
          startLineNumber: 9,
          startColumn: 14,
          endLineNumber: 9,
          endColumn: 18,
        },
        text: "quick",
      },
      versionId: 7,
    });

    expect(actions[2]?.command?.tooltip).toContain("macOS");
    expect(actions[3]?.command?.arguments).toEqual(["quik", "/paper/main.tex"]);
  });
});
