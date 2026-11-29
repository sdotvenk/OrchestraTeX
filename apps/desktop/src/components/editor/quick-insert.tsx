"use client";

import { useEffect, useRef, useState } from "react";
import type { BibEntry, LabelEntry } from "@/lib/latex/bib-parser";
import { figureSnippet, hasPackage, tableSnippet } from "@/lib/latex/quick-insert";

type Props = {
  bibEntries: BibEntry[];
  bibFiles: string[];
  labels: LabelEntry[];
  images: string[];
  mainFile?: string | null;
  preamble: string;
  onInsert: (
    before: string,
    after: string,
    placeholder?: string,
    replaceSelection?: boolean,
  ) => void;
  onAddGraphicx: () => void;
};

export function QuickInsert({
  bibEntries,
  bibFiles,
  labels,
  images,
  mainFile,
  preamble,
  onInsert,
  onAddGraphicx,
}: Props) {
  const [menu, setMenu] = useState<"insert" | "table" | "citation" | "figure" | "reference" | null>(
    null,
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    dialogRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setMenu(null);
        setSelected([]);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenu(null);
        setSelected([]);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menu]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [size, setSize] = useState({ rows: 1, columns: 1 });
  const [refCommand, setRefCommand] = useState("ref");
  const insert = (before: string, after = "", placeholder?: string) => {
    onInsert(before, after, placeholder, placeholder === undefined);
    setMenu(null);
    setSelected([]);
  };
  const open = (next: typeof menu) => {
    setQuery("");
    if (!next) setSelected([]);
    setMenu(next);
  };
  const snippets = [
    ["Equation", "\\begin{equation}\n  ", "\n\\end{equation}", "x"],
    ["Align", "\\begin{align}\n  ", "\n\\end{align}", "x"],
    ["Bulleted list", "\\begin{itemize}\n  \\item ", "\n\\end{itemize}", "Item"],
    ["Numbered list", "\\begin{enumerate}\n  \\item ", "\n\\end{enumerate}", "Item"],
    ["Section", "\\section{", "}", "Title"],
  ] as const;
  const matches = (text: string) => text.toLowerCase().includes(query.toLowerCase());
  const button =
    "block w-full rounded px-2 py-1 text-left text-[12px] hover:bg-subtle focus:bg-subtle";
  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        ref={triggerRef}
        className="btn-ghost rounded px-2 py-1 text-[12px]"
        aria-expanded={menu !== null}
        onClick={() => open(menu ? null : "insert")}
      >
        Insert
      </button>
      {menu && (
        <div
          role="dialog"
          aria-label="Quick insert"
          ref={dialogRef}
          tabIndex={-1}
          className="absolute left-0 top-full z-50 mt-1 w-72 max-w-[calc(100vw-2rem)] max-h-96 overflow-auto rounded-lg border border-border bg-panel p-2 shadow-[var(--shadow-2)]"
        >
          {menu !== "insert" && (
            <button type="button" className={button} onClick={() => open("insert")}>
              ← Back
            </button>
          )}
          {menu === "insert" && (
            <>
              {(
                [
                  ["table", "Table"],
                  ["citation", "Citation"],
                  ["figure", "Figure"],
                  ["reference", "Cross-reference"],
                ] as const
              ).map(([id, label]) => (
                <button type="button" className={button} key={id} onClick={() => open(id)}>
                  {label}…
                </button>
              ))}
              {snippets.map(([label, before, after, placeholder]) => (
                <button
                  type="button"
                  className={button}
                  key={label}
                  onClick={() => insert(before, after, placeholder)}
                >
                  {label}
                </button>
              ))}
            </>
          )}
          {menu === "table" && (
            <>
              <p className="px-2 py-1 text-xs">
                {size.rows} × {size.columns} table
              </p>
              <fieldset className="grid grid-cols-10 gap-1 p-2" aria-label="Table size">
                {Array.from({ length: 100 }, (_, i) => {
                  const rows = Math.floor(i / 10) + 1;
                  const columns = (i % 10) + 1;
                  return (
                    <button
                      type="button"
                      key={`${rows}-${columns}`}
                      aria-label={`${rows} rows, ${columns} columns`}
                      onMouseEnter={() => setSize({ rows, columns })}
                      onFocus={() => setSize({ rows, columns })}
                      onClick={() => {
                        const snippet = tableSnippet(
                          rows,
                          columns,
                          hasPackage(preamble, "booktabs"),
                        );
                        insert(snippet.before, snippet.after);
                      }}
                      className={`size-4 rounded-sm border border-border ${rows <= size.rows && columns <= size.columns ? "bg-accent" : "bg-panel"}`}
                    />
                  );
                })}
              </fieldset>
            </>
          )}
          {(menu === "citation" || menu === "figure" || menu === "reference") && (
            <input
              aria-label={`Search ${menu}`}
              placeholder="Search…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="mb-2 w-full rounded border border-border bg-panel px-2 py-1 text-xs text-foreground"
            />
          )}
          {menu === "citation" && (
            <>
              {bibFiles.length === 0 ? (
                <p className="px-2 text-xs text-muted">
                  Add a bibliography file to insert citations.
                </p>
              ) : bibEntries.length === 0 ? (
                <p className="px-2 text-xs text-muted">No bibliography entries found.</p>
              ) : (
                bibEntries
                  .filter((entry) =>
                    matches([entry.key, entry.title, entry.author, entry.year].join(" ")),
                  )
                  .map((entry) => (
                    <label
                      key={`${entry.file}:${entry.key}`}
                      className="flex gap-2 rounded p-1 text-xs hover:bg-subtle"
                    >
                      <input
                        type="checkbox"
                        checked={selected.includes(entry.key)}
                        onChange={(e) =>
                          setSelected(
                            e.target.checked
                              ? [...selected, entry.key]
                              : selected.filter((key) => key !== entry.key),
                          )
                        }
                      />
                      <span>
                        <strong>{entry.key}</strong>
                        <br />
                        {[entry.title, entry.author, entry.year].filter(Boolean).join(" · ")}
                      </span>
                    </label>
                  ))
              )}
              <button
                type="button"
                disabled={!selected.length}
                className="btn-secondary mt-2 rounded px-2 py-1 text-xs disabled:opacity-50"
                onClick={() => {
                  insert(`\\cite{${selected.join(",")}}`);
                  setSelected([]);
                }}
              >
                Insert citation
              </button>
            </>
          )}
          {menu === "figure" && (
            <>
              {!hasPackage(preamble, "graphicx") && (
                <div className="p-2 text-xs text-muted">
                  graphicx is not loaded.{" "}
                  <button type="button" className="underline" onClick={onAddGraphicx}>
                    Add graphicx
                  </button>
                </div>
              )}
              {images.length === 0 && (
                <p className="px-2 text-xs text-muted">
                  No images found. Import a file using the file tree.
                </p>
              )}
              {images.filter(matches).map((path) => (
                <button
                  type="button"
                  className={`${button} font-mono`}
                  key={path}
                  onClick={() => insert(figureSnippet(path, mainFile))}
                >
                  {path}
                </button>
              ))}
            </>
          )}
          {menu === "reference" && (
            <>
              <label className="block px-2 text-xs">
                Command{" "}
                <select
                  value={refCommand}
                  onChange={(e) => setRefCommand(e.target.value)}
                  className="ml-2 bg-panel"
                >
                  <option value="ref">ref</option>
                  <option value="eqref">eqref</option>
                  {hasPackage(preamble, "cleveref") && <option value="cref">cref</option>}
                </select>
              </label>
              {labels.length === 0 && (
                <p className="px-2 py-2 text-xs text-muted">No labels found in this project.</p>
              )}
              {labels
                .filter((label) => matches(`${label.key} ${label.file}`))
                .map((label) => (
                  <button
                    type="button"
                    className={button}
                    key={`${label.file}:${label.line}:${label.key}`}
                    onClick={() =>
                      insert(
                        `\\${refCommand === "cref" && !hasPackage(preamble, "cleveref") ? "ref" : refCommand}{${label.key}}`,
                      )
                    }
                  >
                    <span className="font-mono">{label.key}</span>{" "}
                    <span className="text-muted">
                      {label.file}:{label.line}
                    </span>
                  </button>
                ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
