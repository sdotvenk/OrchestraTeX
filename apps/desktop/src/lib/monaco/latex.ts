"use client";

import type { Monaco } from "@monaco-editor/react";
import type { editor, languages } from "monaco-editor";
import { latexCommands, latexEnvironments } from "./latex-completions";

// Track Monaco instances that already registered LaTeX language & base providers
const registeredMonacoInstances = new WeakSet<object>();

// Register LaTeX language support
export const registerLaTeXLanguage = (monaco: Monaco) => {
  if (registeredMonacoInstances.has(monaco)) {
    return;
  }
  registeredMonacoInstances.add(monaco);

  // Register the LaTeX language
  monaco.languages.register({
    id: "latex",
    extensions: [".tex", ".sty", ".cls", ".bib"],
  });

  // Set language configuration
  monaco.languages.setLanguageConfiguration("latex", {
    comments: {
      lineComment: "%",
    },
    brackets: [
      ["{", "}"],
      ["[", "]"],
      ["(", ")"],
    ],
    autoClosingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "$", close: "$" },
      { open: "$$", close: "$$" },
      { open: '"', close: '"' },
      { open: "`", close: "'" },
    ],
    surroundingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: "(", close: ")" },
      { open: "$", close: "$" },
      { open: '"', close: '"' },
    ],
    folding: {
      markers: {
        start: /\\begin\{/,
        end: /\\end\{/,
      },
    },
    indentationRules: {
      increaseIndentPattern: /\\begin\{(?!document)/,
      decreaseIndentPattern: /\\end\{(?!document)/,
    },
  });

  // Set tokenizer for syntax highlighting
  monaco.languages.setMonarchTokensProvider("latex", {
    defaultToken: "",
    tokenPostfix: ".latex",

    // Common LaTeX commands
    commands: [
      "documentclass",
      "usepackage",
      "begin",
      "end",
      "section",
      "subsection",
      "subsubsection",
      "chapter",
      "part",
      "paragraph",
      "subparagraph",
      "title",
      "author",
      "date",
      "maketitle",
      "tableofcontents",
      "include",
      "input",
      "bibliography",
      "bibliographystyle",
      "cite",
      "ref",
      "label",
      "footnote",
      "caption",
      "item",
      "textbf",
      "textit",
      "texttt",
      "emph",
      "underline",
      "newcommand",
      "renewcommand",
      "newenvironment",
      "def",
      "let",
      "if",
      "else",
      "fi",
      "ifx",
      "newline",
      "linebreak",
      "pagebreak",
      "newpage",
      "clearpage",
      "hspace",
      "vspace",
      "hfill",
      "vfill",
      "centering",
      "raggedright",
      "raggedleft",
      "frac",
      "sqrt",
      "sum",
      "prod",
      "int",
      "lim",
      "infty",
      "partial",
      "nabla",
      "alpha",
      "beta",
      "gamma",
      "delta",
      "epsilon",
      "theta",
      "lambda",
      "mu",
      "pi",
      "sigma",
      "omega",
    ],

    // Environments
    environments: [
      "document",
      "figure",
      "table",
      "tabular",
      "equation",
      "align",
      "gather",
      "multline",
      "itemize",
      "enumerate",
      "description",
      "quote",
      "quotation",
      "verse",
      "center",
      "flushleft",
      "flushright",
      "abstract",
      "verbatim",
      "lstlisting",
      "minipage",
      "array",
      "matrix",
      "pmatrix",
      "bmatrix",
      "cases",
      "split",
      "theorem",
      "lemma",
      "proof",
      "definition",
      "corollary",
      "example",
      "remark",
    ],

    tokenizer: {
      root: [
        // Comments
        [/%.*$/, "comment"],

        // Math mode
        [/\$\$/, { token: "string.math", next: "@mathDisplay" }],
        [/\$/, { token: "string.math", next: "@mathInline" }],
        [/\\\[/, { token: "string.math", next: "@mathDisplay" }],
        [/\\\(/, { token: "string.math", next: "@mathInline" }],

        // Commands with arguments
        [/\\(begin|end)\s*\{/, { token: "keyword.control", next: "@environment" }],
        [/\\(documentclass|usepackage)\s*(\[)?/, { token: "keyword.control", next: "@options" }],

        // Section commands
        [
          /\\(section|subsection|subsubsection|chapter|part|paragraph|subparagraph)\*?\s*\{/,
          { token: "markup.heading", next: "@braceArg" },
        ],

        // Reference commands
        [/\\(ref|cite|label|pageref|eqref)\s*\{/, { token: "keyword", next: "@braceArg" }],

        // Text formatting
        [/\\(textbf|textit|texttt|emph|underline)\s*\{/, { token: "keyword", next: "@braceArg" }],

        // Other commands
        [/\\[a-zA-Z@]+\*?/, "keyword"],

        // Special characters
        [/\\[{}$&#%_^~\\]/, "constant"],

        // Curly braces groups
        [/\{/, { token: "delimiter.bracket", next: "@braceGroup" }],
        [/\}/, "delimiter.bracket"],

        // Square brackets
        [/\[/, "delimiter.bracket"],
        [/\]/, "delimiter.bracket"],

        // Numbers
        [/-?\d+(\.\d+)?/, "number"],
      ],

      mathInline: [
        [/\$/, { token: "string.math", next: "@pop" }],
        [/\\\)/, { token: "string.math", next: "@pop" }],
        [/\\[a-zA-Z]+/, "keyword"],
        [/[^$\\]+/, "string.math"],
        [/./, "string.math"],
      ],

      mathDisplay: [
        [/\$\$/, { token: "string.math", next: "@pop" }],
        [/\\\]/, { token: "string.math", next: "@pop" }],
        [/\\[a-zA-Z]+/, "keyword"],
        [/[^$\\]+/, "string.math"],
        [/./, "string.math"],
      ],

      environment: [
        [/[a-zA-Z*]+/, "variable.parameter"],
        [/\}/, { token: "keyword.control", next: "@pop" }],
      ],

      options: [
        [/\]/, { token: "delimiter.bracket", next: "@pop" }],
        [/\{/, { token: "delimiter.bracket", next: "@braceArg" }],
        [/[^\]{}]+/, "variable.parameter"],
      ],

      braceArg: [
        [/\{/, { token: "delimiter.bracket", next: "@braceArg" }],
        [/\}/, { token: "delimiter.bracket", next: "@pop" }],
        [/\\[a-zA-Z]+/, "keyword"],
        [/[^{}\\]+/, ""],
      ],

      braceGroup: [
        [/\{/, { token: "delimiter.bracket", next: "@braceGroup" }],
        [/\}/, { token: "delimiter.bracket", next: "@pop" }],
        [/%.*$/, "comment"],
        [/\\[a-zA-Z]+/, "keyword"],
        [/[^{}%\\]+/, ""],
      ],
    },
  });

  // Register completions provider
  monaco.languages.registerCompletionItemProvider("latex", {
    triggerCharacters: ["\\", "{"],
    provideCompletionItems: (
      model: editor.ITextModel,
      position: { lineNumber: number; column: number },
    ) => {
      const word = model.getWordUntilPosition(position);
      const range = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn,
      };

      const linePrefix = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      const suggestions: languages.CompletionItem[] = [];
      if (/(?:^|[^\\])(?:\\\\)*\\[a-zA-Z]*$/.test(linePrefix)) {
        for (const cmd of latexCommands) {
          suggestions.push({
            label: cmd.label,
            kind: monaco.languages.CompletionItemKind.Function,
            insertText: cmd.insertText,
            insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            sortText: String(cmd.rank).padStart(4, "0"),
            range,
          });
        }
      }
      if (/\\begin\{[a-zA-Z*]*$/.test(linePrefix)) {
        for (const [rank, name] of latexEnvironments.entries()) {
          suggestions.push({
            label: name,
            kind: monaco.languages.CompletionItemKind.Snippet,
            insertText: `${name}}\n\t$0\n\\\\end{${name}}`,
            insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            sortText: String(rank).padStart(4, "0"),
            range: {
              ...range,
              endColumn:
                range.endColumn +
                (model.getLineContent(position.lineNumber)[range.endColumn - 1] === "}" ? 1 : 0),
            },
          });
        }
      }

      return { suggestions };
    },
  });
};
