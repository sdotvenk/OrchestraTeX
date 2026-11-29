"use client";

import {
  BookOpenText,
  FilePdf,
  FileText,
  GearSix,
  Hash,
  ListBullets,
  MagnifyingGlass,
  Play,
  Robot,
  SidebarSimple,
  Swatches,
  TerminalWindow,
  WarningCircle,
} from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { BibEntry, LabelEntry } from "@/lib/latex";
import type { LatexDiagnostic } from "@/lib/latex/types";
import { Modal } from "./modal";

export interface CommandPaletteItem {
  id: string;
  group: "Files" | "Sections & Labels" | "Citations" | "Diagnostics" | "Actions";
  title: string;
  subtitle?: string;
  shortcut?: string;
  mono?: boolean;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  files: string[];
  labels: LabelEntry[];
  bibEntries: BibEntry[];
  diagnostics: LatexDiagnostic[];
  onOpenFile: (path: string, line?: number) => void;
  actions: Omit<CommandPaletteItem, "group">[];
}

export function CommandPalette({
  open,
  onClose,
  files,
  labels,
  bibEntries,
  diagnostics,
  onOpenFile,
  actions,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const resultsId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelectedIndex(0);
  }, [open]);

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = [];

    for (const f of files.slice(0, 120)) {
      items.push({
        id: `file:${f}`,
        group: "Files",
        title: f.split("/").pop() ?? f,
        subtitle: f,
        mono: true,
        onSelect: () => onOpenFile(f),
      });
    }

    for (const lbl of labels.slice(0, 80)) {
      items.push({
        id: `label:${lbl.file}:${lbl.key}`,
        group: "Sections & Labels",
        title: `\\label{${lbl.key}}`,
        subtitle: `${lbl.file}:${lbl.line}`,
        mono: true,
        onSelect: () => onOpenFile(lbl.file, lbl.line),
      });
    }

    for (const bib of bibEntries.slice(0, 80)) {
      items.push({
        id: `bib:${bib.key}`,
        group: "Citations",
        title: `@${bib.key}`,
        subtitle: [bib.title, bib.author, bib.year].filter(Boolean).join(" · "),
        mono: true,
        onSelect: () => {
          if (bib.file) onOpenFile(bib.file);
        },
      });
    }

    for (const d of diagnostics.slice(0, 30)) {
      items.push({
        id: `diag:${d.file}:${d.line}:${d.message}`,
        group: "Diagnostics",
        title: d.message,
        subtitle: `${d.severity} · ${d.file}${d.line > 0 ? `:${d.line}` : ""}`,
        onSelect: () => onOpenFile(d.file.replace(/^\.\//, ""), d.line > 0 ? d.line : undefined),
      });
    }

    return [...items, ...actions.map((item) => ({ ...item, group: "Actions" as const }))];
  }, [actions, bibEntries, diagnostics, files, labels, onOpenFile]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) {
      // Show top files + actions when empty
      const topFiles = allItems.filter((i) => i.group === "Files").slice(0, 6);
      const topDiags = allItems.filter((i) => i.group === "Diagnostics").slice(0, 3);
      const actions = allItems.filter((i) => i.group === "Actions");
      return [...topDiags, ...topFiles, ...actions];
    }
    return allItems
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          (item.subtitle ?? "").toLowerCase().includes(q) ||
          item.group.toLowerCase().includes(q),
      )
      .slice(0, 24);
  }, [allItems, query]);

  const grouped = useMemo(() => {
    const map = new Map<CommandPaletteItem["group"], CommandPaletteItem[]>();
    for (const item of filtered) {
      const list = map.get(item.group) ?? [];
      list.push(item);
      map.set(item.group, list);
    }
    return [...map.entries()];
  }, [filtered]);

  useEffect(() => {
    if (open)
      document
        .getElementById(`${resultsId}-${selectedIndex}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [open, resultsId, selectedIndex]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIndex((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIndex((i) =>
        filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0,
      );
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const target = filtered[selectedIndex];
      if (target) {
        onClose();
        target.onSelect();
      }
    }
  };

  const renderIcon = (item: CommandPaletteItem) => {
    if (item.group === "Files") return <FileText className="size-4 text-muted shrink-0" />;
    if (item.group === "Sections & Labels") return <Hash className="size-4 text-accent shrink-0" />;
    if (item.group === "Citations") return <BookOpenText className="size-4 text-muted shrink-0" />;
    if (item.group === "Diagnostics")
      return <WarningCircle className="size-4 text-error shrink-0" />;
    if (item.id === "act:compile") return <Play className="size-4 text-primary shrink-0" />;
    if (item.id === "act:pdf") return <FilePdf className="size-4 text-muted shrink-0" />;
    if (item.id === "act:agent") return <Robot className="size-4 text-muted shrink-0" />;
    if (item.id === "act:sidebar") return <SidebarSimple className="size-4 text-muted shrink-0" />;
    if (item.id === "act:terminal")
      return <TerminalWindow className="size-4 text-muted shrink-0" />;
    if (item.id === "act:palette") return <Swatches className="size-4 text-muted shrink-0" />;
    if (item.id === "act:settings") return <GearSix className="size-4 text-muted shrink-0" />;
    return <ListBullets className="size-4 text-muted shrink-0" />;
  };

  return (
    <Modal
      title="Command palette"
      onClose={onClose}
      initialFocus={inputRef}
      className="max-w-[600px]"
    >
      <div className="flex items-center gap-2.5 px-4 h-12 border-b border-border">
        <MagnifyingGlass className="size-4 text-muted-foreground shrink-0" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Search commands and project files"
          aria-controls={resultsId}
          aria-expanded="true"
          aria-activedescendant={
            filtered[selectedIndex] ? `${resultsId}-${selectedIndex}` : undefined
          }
          onKeyDown={handleKeyDown}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setSelectedIndex(0);
          }}
          placeholder="Find files, \labels, @citations, or commands..."
          className="flex-1 bg-transparent text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none"
        />
        <kbd>esc</kbd>
      </div>

      <div
        id={resultsId}
        role="listbox"
        aria-label="Search results"
        className="max-h-[380px] overflow-y-auto p-2 space-y-2"
      >
        {filtered.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted">No matching results.</div>
        ) : (
          grouped.map(([groupName, items]) => (
            <div key={groupName}>
              <div className="px-2.5 py-1 text-[11px] font-medium text-muted">{groupName}</div>
              <div className="space-y-0.5">
                {items.map((item) => {
                  const idx = filtered.indexOf(item);
                  const isSelected = idx === selectedIndex;
                  return (
                    <button
                      key={item.id}
                      id={`${resultsId}-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      tabIndex={-1}
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => {
                        onClose();
                        item.onSelect();
                      }}
                      className={`w-full px-2.5 h-9 rounded-lg flex items-center gap-2.5 text-left transition-colors ${
                        isSelected
                          ? "bg-accent-soft text-foreground-strong"
                          : "text-foreground hover:bg-subtle"
                      }`}
                    >
                      {renderIcon(item)}
                      <span
                        className={`text-[13px] truncate ${
                          item.mono ? "font-mono text-[12.5px]" : "font-medium"
                        }`}
                      >
                        {item.title}
                      </span>
                      {item.subtitle && (
                        <span className="text-[11.5px] text-muted truncate flex-1">
                          {item.subtitle}
                        </span>
                      )}
                      {item.shortcut && <kbd className="ml-auto shrink-0">{item.shortcut}</kbd>}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </Modal>
  );
}
