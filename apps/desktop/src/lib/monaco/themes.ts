"use client";

import type { Monaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";

const tokenGroups = [
  {
    tokens: ["comment", "punctuation.definition.comment", "string.comment"],
    color: "muted",
    fontStyle: "italic",
  },
  { tokens: ["keyword", "markup.heading"], color: "keyword", fontStyle: "bold" },
  {
    tokens: ["storage", "support", "constant", "string.math", "type", "namespace"],
    color: "accent",
  },
  { tokens: ["entity.name", "entity.name.function", "identifier.function"], color: "violet" },
  { tokens: ["entity.name.tag", "tag", "attribute.name"], color: "green" },
  {
    tokens: [
      "variable",
      "string",
      "number",
      "regexp",
      "attribute.value",
      "punctuation.definition.string",
    ],
    color: "string",
  },
  { tokens: ["delimiter", "operator"], color: "delimiter" },
];

export function defineEditorThemes(monaco: Monaco, diff = false) {
  for (const mode of ["light", "dark"] as const) {
    const probe = document.createElement("span");
    probe.hidden = true;
    probe.className = mode === "dark" ? "theme-preview-nocturne" : "theme-preview-lux";
    document.body.append(probe);
    const styles = getComputedStyle(probe);
    const token = (name: string) => styles.getPropertyValue(`--${name}`).trim();
    const color = (name: string) => token(`editor-${name}`);
    const tokenHex = (name: string) => {
      const hex = color(name).slice(1);
      return hex.length === 3 ? Array.from(hex, (digit) => digit.repeat(2)).join("") : hex;
    };
    const background = color("background");
    const foreground = color("text");
    if (!background || !foreground) {
      probe.remove();
      continue;
    }
    const rules: editor.ITokenThemeRule[] = [
      { token: "", foreground: tokenHex("text"), background: tokenHex("background") },
      ...tokenGroups.flatMap(({ tokens, color: name, fontStyle }) =>
        tokens.map((token) => ({ token, foreground: tokenHex(name), fontStyle })),
      ),
    ];
    const colors: Record<string, string> = {
      "editor.background": background,
      "editor.foreground": foreground,
      "editorLineNumber.foreground": color("muted"),
      "editorLineNumber.activeForeground": foreground,
      "editorCursor.foreground": color("strong"),
      "editorCursor.background": background,
      "editor.lineHighlightBackground": color("line"),
      "editor.lineHighlightBorder": color("line"),
      "editor.selectionBackground": color("selection"),
      "editor.inactiveSelectionBackground": color("selection"),
      "editor.selectionHighlightBackground": color("selection"),
      "editorBracketMatch.background": color("selection"),
      "editorBracketMatch.border": color("delimiter"),
      "editor.findMatchBackground": color("find"),
      "editor.findMatchHighlightBackground": color("find"),
      "editor.wordHighlightBackground": color("selection"),
      "editor.wordHighlightStrongBackground": color("selection"),
      "editorGutter.background": background,
      "editorGutter.modifiedBackground": color("accent"),
      "editorGutter.addedBackground": color("green"),
      "editorGutter.deletedBackground": color("keyword"),
      "editorWidget.background": token("panel"),
      "editorWidget.border": token("line"),
      "editorWidget.foreground": foreground,
      "editorSuggestWidget.background": token("panel"),
      "editorSuggestWidget.border": token("line"),
      "editorSuggestWidget.foreground": foreground,
      "editorSuggestWidget.selectedBackground": color("selection"),
      "editorSuggestWidget.highlightForeground": color("accent"),
      "editorHoverWidget.background": token("panel"),
      "editorHoverWidget.border": token("line"),
      "editorHoverWidget.foreground": foreground,
      "editorError.foreground": color("keyword"),
      "editorWarning.foreground": color("string"),
      "editorInfo.foreground": color("accent"),
      "diffEditor.insertedTextBackground": color("added-word"),
      "diffEditor.removedTextBackground": color("removed-word"),
      "diffEditor.insertedLineBackground": color("added"),
      "diffEditor.removedLineBackground": color("removed"),
      "diffEditorGutter.insertedLineBackground": color("added"),
      "diffEditorGutter.removedLineBackground": color("removed"),
      "diffEditor.border": token("line"),
      "diffEditor.diagonalFill": color("line"),
    };
    probe.remove();
    monaco.editor.defineTheme(`${diff ? "diff" : "one"}-${mode}`, {
      base: mode === "dark" ? "vs-dark" : "vs",
      inherit: false,
      rules,
      colors,
    });
  }
}
