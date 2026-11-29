"use client";

import "@/lib/monaco/config";

import { DiffEditor, type DiffOnMount, type Monaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { useTheme } from "next-themes";
import { memo, useCallback, useEffect, useRef } from "react";
import { isNocturneAppearance } from "@/lib/editor/appearance";
import { resolveMonoFontFamily } from "@/lib/editor/font-stacks";
import type { EditorSettings } from "@/lib/editor/types";

import { defineEditorThemes } from "@/lib/monaco/themes";

// Detect language from file path
const getLanguageFromPath = (filePath: string): string => {
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  const languageMap: Record<string, string> = {
    tex: "latex",
    bib: "bibtex",
    js: "javascript",
    jsx: "javascript",
    ts: "typescript",
    tsx: "typescript",
    py: "python",
    md: "markdown",
    json: "json",
    css: "css",
    html: "html",
    xml: "xml",
    yaml: "yaml",
    yml: "yaml",
    rs: "rust",
    go: "go",
    java: "java",
    c: "c",
    cpp: "cpp",
    h: "c",
    hpp: "cpp",
  };
  return languageMap[ext] || "plaintext";
};

type Props = {
  original: string;
  modified: string;
  filePath?: string;
  language?: string;
  className?: string;
  editorSettings?: Partial<EditorSettings>;
};

export const MonacoDiffEditor = memo(function MonacoDiffEditor({
  original,
  modified,
  filePath,
  language,
  className = "",
  editorSettings,
}: Props) {
  const editorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const isDisposingRef = useRef(false);
  const { resolvedTheme } = useTheme();

  const diffTheme = isNocturneAppearance(resolvedTheme) ? "diff-dark" : "diff-light";
  const detectedLanguage = language || (filePath ? getLanguageFromPath(filePath) : "plaintext");

  const handleBeforeMount = useCallback((monaco: Monaco) => {
    defineEditorThemes(monaco, true);
  }, []);

  const handleEditorDidMount: DiffOnMount = useCallback((editor, monaco) => {
    editorRef.current = editor;
    monacoRef.current = monaco;
    isDisposingRef.current = false;
    void document.fonts.ready.then(() => monaco.editor.remeasureFonts());
  }, []);

  // Reactively switch theme when app mode changes
  useEffect(() => {
    if (monacoRef.current) {
      monacoRef.current.editor.setTheme(diffTheme);
    }
  }, [diffTheme]);

  // Cleanup effect to properly dispose the editor before unmount
  useEffect(() => {
    return () => {
      if (editorRef.current && !isDisposingRef.current) {
        isDisposingRef.current = true;
        try {
          // Get the models before disposing
          const originalModel = editorRef.current.getModel()?.original;
          const modifiedModel = editorRef.current.getModel()?.modified;

          // Dispose the editor first (this should reset the widget)
          editorRef.current.dispose();

          // Then dispose the models if they exist and aren't already disposed
          try {
            if (originalModel && !originalModel.isDisposed()) {
              originalModel.dispose();
            }
          } catch {
            // Ignore errors during model disposal
          }
          try {
            if (modifiedModel && !modifiedModel.isDisposed()) {
              modifiedModel.dispose();
            }
          } catch {
            // Ignore errors during model disposal
          }
        } catch {
          // Silently ignore disposal errors
        }
        editorRef.current = null;
      }
    };
  }, []);

  return (
    <div className={`flex flex-col ${className}`}>
      <DiffEditor
        height="100%"
        language={detectedLanguage}
        original={original}
        modified={modified}
        theme={diffTheme}
        beforeMount={handleBeforeMount}
        onMount={handleEditorDidMount}
        options={{
          readOnly: true,
          renderSideBySide: true,
          enableSplitViewResizing: true,
          ignoreTrimWhitespace: false,
          renderIndicators: true,
          originalEditable: false,
          automaticLayout: true,
          minimap: { enabled: false },
          scrollBeyondLastLine: false,
          wordWrap: "on",
          diffWordWrap: "on",
          fontSize: editorSettings?.fontSize ?? 13,
          fontFamily: resolveMonoFontFamily(editorSettings?.fontFamily),
          lineNumbers: "on",
          lineHeight: editorSettings?.lineHeight ?? 1.5,
          padding: { top: 12, bottom: 12 },
          scrollbar: {
            vertical: "visible",
            horizontal: "visible",
            useShadows: false,
            verticalScrollbarSize: 10,
            horizontalScrollbarSize: 10,
          },
          renderLineHighlight: "none",
          folding: false,
          glyphMargin: false,
          contextmenu: false,
        }}
        loading={
          <div className="flex items-center justify-center h-full bg-background">
            <div className="text-sm text-muted-foreground">Loading diff...</div>
          </div>
        }
      />
    </div>
  );
});
