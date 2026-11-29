"use client";

import type { FileNode } from "@orchestratex/shared";
import {
  CaretLeftIcon,
  FilePlusIcon,
  FolderIcon,
  FolderPlusIcon,
  MagnifyingGlassIcon,
  UploadSimpleIcon,
  XIcon,
} from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { type ComponentProps, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { EditorErrorBoundary } from "@/components/editor/editor-error-boundary";
import { type FileOperations, FileTree, type FileVoiceDot } from "@/components/editor/file-tree";
import { useToast } from "@/components/ui/toast";
import { createSearchPattern } from "@/lib/editor/project-search";
import { shouldFocusSearch } from "@/lib/editor/search-focus";

type FileSidebarPanelProps = Pick<
  ComponentProps<typeof FileTree>,
  | "onPlanRename"
  | "onApplyRename"
  | "onSetMainFile"
  | "onAskAgentOpening"
  | "mainFile"
  | "gitStatusByPath"
  | "errorCountByPath"
  | "activeProviderId"
> & {
  searchFocusRequest: number;
  lastHandledSearchFocus: RefObject<number>;
  projectPath: string | null;
  files: FileNode[];
  selectedFile?: string;
  highlightedFile: string | null;
  onFileSelect: (path: string) => void;
  readFile: (path: string) => Promise<string | null>;
  onSearchResult: (path: string, line: number) => void;
  onCreateFile: () => void;
  onCreateDirectory: () => void;
  onRefreshFiles: () => void | Promise<void>;
  sidebarShortcut: string;
  onCollapseSidebar: () => void;
  fileOperations: FileOperations;
  fileVoiceDots?: Record<string, FileVoiceDot[]>;
};

export function FileSidebarPanel({
  searchFocusRequest,
  lastHandledSearchFocus,
  projectPath,
  files,
  selectedFile,
  highlightedFile,
  onFileSelect,
  readFile,
  onSearchResult,
  onCreateFile,
  onCreateDirectory,
  onRefreshFiles,
  sidebarShortcut,
  onCollapseSidebar,
  fileOperations,
  fileVoiceDots,
  ...fileActions
}: FileSidebarPanelProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [searchError, setSearchError] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [regex, setRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [results, setResults] = useState<
    { path: string; line: number; text: string; matches: { start: number; end: number }[] }[]
  >([]);
  const [searching, setSearching] = useState(false);
  const { pattern, error } = useMemo(() => {
    try {
      return {
        pattern: createSearchPattern(searchQuery, { regex, matchCase, wholeWord }),
        error: "",
      };
    } catch {
      return {
        pattern: null,
        error: "Check the regular expression and try again",
      };
    }
  }, [searchQuery, regex, matchCase, wholeWord]);

  useEffect(() => {
    let cancelled = false;
    let worker: Worker | null = null;
    if (!pattern || !projectPath) {
      setResults([]);
      setSearching(false);
      return;
    }
    setResults([]);
    setSearchError("");
    setSearching(true);
    const timer = setTimeout(() => {
      const paths: string[] = [];
      const visit = (nodes: FileNode[]) => {
        for (const node of nodes) {
          if (node.type === "directory") visit(node.children ?? []);
          else if (
            !/\.(pdf|png|jpe?g|gif|webp|ico|svgz|zip|gz|tar|woff2?|ttf|otf|mp[34]|mov|exe|dll|so|dylib)$/i.test(
              node.name,
            )
          )
            paths.push(node.path);
        }
      };
      visit(files);
      void (async () => {
        const found: typeof results = [];
        let failed = false;
        worker = new Worker(new URL("../../lib/editor/project-search.worker.ts", import.meta.url));
        const reads = new Map<number, Promise<string | null>>();
        const schedule = (index: number) => {
          const path = paths[index];
          if (path !== undefined)
            reads.set(
              index,
              readFile(path).catch(() => null),
            );
        };
        for (let i = 0; i < 4; i++) schedule(i);
        for (let index = 0; index < paths.length; index++) {
          const path = paths[index];
          if (path === undefined) break;
          if (cancelled || failed || found.length >= 1000) break;
          const text = await reads.get(index);
          reads.delete(index);
          schedule(index + 4);
          if (cancelled) break;
          if (text == null) continue;
          const matches = await new Promise<typeof results>((resolve) => {
            if (!worker) return resolve([]);
            worker.onmessage = (event: MessageEvent<typeof results>) => resolve(event.data);
            const fail = () => {
              failed = true;
              if (!cancelled) setSearchError("Couldn’t search this project. Try again.");
              resolve([]);
            };
            worker.onerror = fail;
            worker.onmessageerror = fail;
            worker.postMessage({
              path,
              text,
              query: searchQuery,
              options: { regex, matchCase, wholeWord },
              limit: 1000 - found.length,
            });
          });
          found.push(...matches);
        }
        worker?.terminate();
        if (!cancelled) {
          setResults(found);
          setSearching(false);
        }
      })();
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      worker?.terminate();
    };
  }, [pattern, files, projectPath, readFile, searchQuery, regex, matchCase, wholeWord]);

  useEffect(() => {
    if (shouldFocusSearch(lastHandledSearchFocus.current, searchFocusRequest)) {
      lastHandledSearchFocus.current = searchFocusRequest;
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }
  }, [lastHandledSearchFocus, searchFocusRequest]);

  const { toast } = useToast();

  if (!projectPath) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-4 text-center text-muted">
        <FolderIcon className="w-8 h-8 mb-2 opacity-30" />
        <p className="text-xs">No folder open</p>
      </div>
    );
  }

  const handleImportFiles = async () => {
    try {
      const imported = await invoke<string[]>("import_external_file");
      if (imported.length === 0) return;
      await onRefreshFiles();
      for (const path of imported) onFileSelect(path);
    } catch {
      toast(
        "Couldn’t import files. Check that the project folder is writable, then try again.",
        "error",
      );
    }
  };

  return (
    <>
      <div className="h-7 px-1 pl-2 flex items-center" title={projectPath}>
        <span className="ox-sec">Files</span>
        <div className="ml-auto flex items-center">
          <button
            type="button"
            onClick={onCreateFile}
            className="size-7 rounded-[7px] inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle transition-colors"
            title="New File"
            aria-label="New file"
          >
            <FilePlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={onCreateDirectory}
            className="size-7 rounded-[7px] inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle transition-colors"
            title="New Folder"
            aria-label="New folder"
          >
            <FolderPlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={() => void handleImportFiles()}
            className="size-7 rounded-[7px] inline-flex items-center justify-center text-muted hover:text-foreground hover:bg-subtle transition-colors"
            title="Import / Upload Files"
            aria-label="Upload"
          >
            <UploadSimpleIcon className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            id="collapse-project-sidebar"
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-lg text-muted transition-colors hover:bg-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-accent"
            title={`Collapse project sidebar (${sidebarShortcut})`}
            aria-label="Collapse project sidebar"
            onClick={onCollapseSidebar}
          >
            <CaretLeftIcon className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="flex items-center gap-1.5 rounded-[7px] border border-border bg-panel px-2 py-1 mx-0.5 mb-1 text-[12px]">
        <MagnifyingGlassIcon className="w-3 h-3 text-muted shrink-0" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Find in project"
          aria-label="Find in project"
          className="w-full min-w-0 bg-transparent text-foreground placeholder:text-muted focus:outline-none text-[12px]"
        />
        {searchQuery ? (
          <button
            type="button"
            onClick={() => setSearchQuery("")}
            className="ml-auto text-muted hover:text-foreground shrink-0"
            aria-label="Clear search"
          >
            <XIcon className="w-3 h-3" aria-hidden="true" />
          </button>
        ) : (
          <span className="ml-auto font-mono text-[10.5px] text-muted shrink-0">⇧⌘F</span>
        )}
      </div>

      <div className="flex items-center gap-1 px-1 pb-1">
        {(
          [
            ["Aa", "Match case", matchCase, setMatchCase],
            ["ab", "Whole word", wholeWord, setWholeWord],
            [".*", "Regular expression", regex, setRegex],
          ] as const
        ).map(([label, title, active, toggle]) => (
          <button
            key={title}
            type="button"
            title={title}
            aria-label={title}
            aria-pressed={active}
            onClick={() => toggle(!active)}
            className={`rounded px-1.5 py-0.5 text-xs ${active ? "bg-accent-soft text-foreground" : "text-muted hover:bg-subtle"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {(error || searchError) && (
        <p role="alert" className="px-2 pb-1 text-xs text-error">
          {error || searchError}
        </p>
      )}
      {searchQuery ? (
        <div className="flex-1 min-h-0 overflow-auto text-xs" aria-live="polite">
          {searching ? (
            <p className="px-2 text-muted">Searching…</p>
          ) : results.length === 0 && !error && !searchError ? (
            <p className="px-2 text-muted">No matches</p>
          ) : null}
          {results.map((result) => (
            <button
              key={`${result.path}:${result.line}`}
              type="button"
              onClick={() => onSearchResult(result.path, result.line)}
              className="block w-full px-2 py-1 text-left hover:bg-subtle"
            >
              <span className="block truncate text-muted">
                {result.path}:{result.line}
              </span>
              <span className="block truncate">
                {result.matches.flatMap((match, index) => [
                  result.text.slice(
                    index === 0 ? 0 : (result.matches[index - 1]?.end ?? 0),
                    match.start,
                  ),
                  <mark
                    key={`${match.start}:${match.end}`}
                    className="bg-accent-soft text-foreground"
                  >
                    {result.text.slice(match.start, match.end)}
                  </mark>,
                ])}
                {result.text.slice(result.matches.at(-1)?.end ?? 0)}
              </span>
            </button>
          ))}
        </div>
      ) : (
        <EditorErrorBoundary>
          <FileTree
            key={projectPath}
            {...fileActions}
            files={files}
            selectedFile={selectedFile}
            highlightedFile={highlightedFile}
            onFileSelect={onFileSelect}
            className="flex-1 min-h-0 overflow-hidden"
            fileOperations={fileOperations}
            projectPath={projectPath}
            onRefresh={onRefreshFiles}
            fileVoiceDots={fileVoiceDots}
          />
        </EditorErrorBoundary>
      )}
    </>
  );
}
