"use client";

import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import {
  copyLineDown,
  defaultKeymap,
  deleteLine,
  history,
  historyKeymap,
  indentLess,
  indentMore,
  indentWithTab,
  moveLineDown,
  moveLineUp,
  selectLine,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  HighlightStyle,
  indentOnInput,
  StreamLanguage,
  syntaxHighlighting,
} from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { memo, useEffect, useRef, useState } from "react";
import { EDITOR_MONO_FONT_FAMILY } from "@/lib/editor/font-stacks";

const latexLanguage = StreamLanguage.define(stex);

const latexHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--editor-keyword)" },
  { tag: tags.comment, color: "var(--editor-muted)", fontStyle: "italic" },
  { tag: tags.string, color: "var(--editor-string)" },
  { tag: tags.number, color: "var(--editor-accent)" },
  { tag: tags.operator, color: "var(--editor-keyword)" },
  { tag: tags.bracket, color: "var(--editor-delimiter)" },
  { tag: tags.meta, color: "var(--editor-violet)" },
  { tag: tags.tagName, color: "var(--editor-green)" },
  { tag: tags.attributeName, color: "var(--editor-violet)" },
  { tag: tags.atom, color: "var(--editor-accent)" },
  { tag: tags.special(tags.string), color: "var(--editor-string)" },
]);

const latexEditorTheme = EditorView.theme({
  "&": {
    fontSize: "14px",
    fontFamily: EDITOR_MONO_FONT_FAMILY,
    backgroundColor: "var(--editor-background)",
    color: "var(--editor-text)",
    height: "100%",
  },
  ".cm-content": {
    caretColor: "var(--editor-text)",
    padding: "16px 0",
  },
  ".cm-cursor": {
    borderLeftColor: "var(--editor-text)",
    borderLeftWidth: "2px",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-line)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--editor-line)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--editor-background)",
    color: "var(--editor-muted)",
    border: "none",
    borderRight: "1px solid var(--line)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 16px 0 8px",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 4px",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "var(--editor-selection)",
    outline: "1px solid var(--editor-delimiter)",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    height: "100%",
  },
  ".cm-scroller::-webkit-scrollbar": {
    width: "12px",
    height: "12px",
    backgroundColor: "var(--editor-line)",
  },
  ".cm-scroller::-webkit-scrollbar-track": {
    backgroundColor: "var(--editor-line)",
    borderLeft: "1px solid var(--line)",
  },
  ".cm-scroller::-webkit-scrollbar-thumb": {
    backgroundColor: "var(--editor-muted)",
    border: "1px solid var(--editor-delimiter)",
    borderRadius: "0",
  },
  ".cm-scroller::-webkit-scrollbar-thumb:hover": {
    backgroundColor: "var(--editor-delimiter)",
    borderColor: "var(--editor-text)",
  },
  ".cm-scroller::-webkit-scrollbar-corner": {
    backgroundColor: "var(--editor-line)",
  },
});

type Props = {
  content?: string;
  readOnly?: boolean;
  className?: string;
  onContentChange?: (content: string) => void;
};

export const LaTeXEditor = memo(function LaTeXEditor({
  content = "",
  readOnly = false,
  className = "",
  onContentChange,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const [mounted, setMounted] = useState(false);
  const contentRef = useRef(content);
  const isExternalUpdateRef = useRef(false);
  const onContentChangeRef = useRef(onContentChange);

  // Update ref in effect to avoid render-phase side effects
  useEffect(() => {
    onContentChangeRef.current = onContentChange;
  }, [onContentChange]);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!mounted || !containerRef.current) return;

    const readOnlyCompartment = new Compartment();

    const state = EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        foldGutter(),
        drawSelection(),
        rectangularSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        highlightSelectionMatches(),
        latexLanguage,
        syntaxHighlighting(latexHighlightStyle),
        latexEditorTheme,
        readOnlyCompartment.of(EditorState.readOnly.of(readOnly)),
        keymap.of([
          { key: "Mod-s", run: () => true },
          {
            key: "Mod-/",
            run: (view) => {
              const { state } = view;
              const changes: { from: number; to: number; insert: string }[] = [];
              for (const range of state.selection.ranges) {
                const line = state.doc.lineAt(range.from);
                const lineText = line.text;
                if (lineText.trimStart().startsWith("%")) {
                  const commentIndex = lineText.indexOf("%");
                  changes.push({
                    from: line.from + commentIndex,
                    to: line.from + commentIndex + (lineText[commentIndex + 1] === " " ? 2 : 1),
                    insert: "",
                  });
                } else {
                  changes.push({
                    from: line.from,
                    to: line.from,
                    insert: "% ",
                  });
                }
              }
              view.dispatch({ changes });
              return true;
            },
          },
          { key: "Mod-l", run: selectLine },
          { key: "Mod-Shift-k", run: deleteLine },
          { key: "Mod-Shift-d", run: copyLineDown },
          { key: "Alt-ArrowUp", run: moveLineUp },
          { key: "Alt-ArrowDown", run: moveLineDown },
          { key: "Mod-]", run: indentMore },
          { key: "Mod-[", run: indentLess },
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
          ...closeBracketsKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update: { docChanged: boolean; state: EditorState }) => {
          if (update.docChanged && !isExternalUpdateRef.current) {
            const newContent = update.state.doc.toString();
            contentRef.current = newContent;
            onContentChangeRef.current?.(newContent);
          }
        }),
      ],
    });

    const view = new EditorView({
      state,
      parent: containerRef.current,
    });

    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- content is handled by separate effect below
  }, [mounted, readOnly, content]);

  useEffect(() => {
    if (!viewRef.current || content === contentRef.current) return;

    isExternalUpdateRef.current = true;
    const view = viewRef.current;
    const currentContent = view.state.doc.toString();

    if (content !== currentContent) {
      view.dispatch({
        changes: {
          from: 0,
          to: currentContent.length,
          insert: content,
        },
      });
      contentRef.current = content;
    }
    isExternalUpdateRef.current = false;
  }, [content]);

  if (!mounted) {
    const skeletonRows = [70, 45, 60, 80, 35].map((width) => ({
      id: `latex-editor-skeleton-${width}`,
      width,
    }));

    return (
      <div className={`flex flex-col ${className}`}>
        <div className="flex items-center justify-between px-4 py-2 border-b border-border bg-background">
          <div className="h-4 w-24 bg-surface-tertiary animate-pulse" />
          <div className="h-4 w-32 bg-surface-tertiary animate-pulse" />
        </div>
        <div className="flex-1 bg-background p-4 space-y-2">
          {skeletonRows.map(({ id, width }) => (
            <div key={id} className="flex gap-4">
              <div className="w-8 h-4 bg-surface-secondary animate-pulse" />
              <div
                className="flex-1 h-4 bg-surface-secondary animate-pulse"
                style={{ width: `${width}%` }}
              />
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className={`flex flex-col ${className}`}>
      <div ref={containerRef} className="flex-1 overflow-hidden" />
    </div>
  );
});
