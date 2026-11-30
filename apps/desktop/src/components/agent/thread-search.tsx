"use client";

import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { type KeyboardEvent, useEffect, useState } from "react";
import type { MessageSearchHit, MessageSearchResults } from "@/lib/agent/thread-search";
import type { ThreadSummary } from "@/lib/agent/types";

export function useThreadSearch(projectPath: string | null | undefined) {
  const [query, setQuery] = useState("");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [response, setResponse] = useState<{
    projectPath: string;
    query: string;
    includeArchived: boolean;
    results: MessageSearchResults | null;
  } | null>(null);
  const term = query.trim();
  const searchable = Boolean(projectPath && term);
  useEffect(() => {
    if (!projectPath || !term) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      try {
        const results = await invoke<MessageSearchResults>("agent_search_messages", {
          projectPath,
          query: term,
          includeArchived,
        });
        if (!cancelled) setResponse({ projectPath, query: term, includeArchived, results });
      } catch {
        if (!cancelled) setResponse({ projectPath, query: term, includeArchived, results: null });
      }
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [projectPath, term, includeArchived]);

  const current =
    searchable &&
    response?.projectPath === projectPath &&
    response?.query === term &&
    response.includeArchived === includeArchived
      ? response
      : null;

  return {
    query,
    setQuery,
    includeArchived,
    setIncludeArchived,
    results: current?.results,
    pending: searchable && !current,
    failed: current?.results === null,
  };
}

export function clearThreadSearch(
  event: KeyboardEvent,
  search: ReturnType<typeof useThreadSearch>,
) {
  const target = event.target;
  if (
    event.key === "Escape" &&
    search.query &&
    !event.defaultPrevented &&
    target instanceof Element &&
    !target.closest('input:not([data-thread-search]), [role="menu"]')
  ) {
    event.preventDefault();
    search.setQuery("");
  }
}

export function ThreadSearchControls({ search }: { search: ReturnType<typeof useThreadSearch> }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <div className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-border bg-panel px-2 focus-within:border-accent">
        <MagnifyingGlass size={14} className="shrink-0 text-muted" aria-hidden="true" />
        <input
          data-thread-search
          type="text"
          value={search.query}
          onChange={(event) => search.setQuery(event.target.value)}
          maxLength={256}
          placeholder="Search threads"
          aria-label="Search threads and messages"
          aria-keyshortcuts="Meta+K Meta+F Control+K Control+F"
          className="w-full min-w-0 bg-transparent text-xs text-foreground placeholder:text-muted focus:outline-none"
        />
        {search.query && (
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.parentElement?.querySelector("input")?.focus();
              search.setQuery("");
            }}
            aria-label="Clear search"
            className="shrink-0 rounded p-0.5 text-muted hover:bg-subtle hover:text-foreground"
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </div>
      <button
        type="button"
        aria-pressed={search.includeArchived}
        onClick={() => search.setIncludeArchived(!search.includeArchived)}
        className="btn btn-secondary shrink-0 aria-pressed:border-accent! aria-pressed:bg-accent-soft! aria-pressed:text-accent!"
        title="Include archived threads"
      >
        Archived
      </button>
    </div>
  );
}

export function ThreadMessageResults({
  search,
  threads,
  onSelect,
}: {
  search: ReturnType<typeof useThreadSearch>;
  threads: ThreadSummary[];
  onSelect: (hit: MessageSearchHit) => void;
}) {
  if (!search.query.trim()) return null;
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const hits = search.results?.hits.filter((hit) => byId.has(hit.threadId)) ?? [];
  return (
    <section aria-label="Matching messages" className="mt-2 space-y-1 border-t border-border pt-2">
      <h3 className="px-1 text-xs font-semibold text-muted">Messages</h3>
      <div role="status" className="px-1 text-xs text-muted">
        {search.pending
          ? "Searching messages…"
          : search.failed
            ? "Couldn’t search messages."
            : hits.length === 0
              ? "No matching messages."
              : null}
        {search.results?.limited && (
          <div>Showing a limited search. Try a more specific phrase.</div>
        )}
      </div>
      {hits.map((hit) => (
        <button
          key={JSON.stringify([hit.threadId, hit.messageId])}
          type="button"
          onClick={() => onSelect(hit)}
          className="block w-full min-w-0 rounded-lg px-2 py-1.5 text-left hover:bg-subtle"
        >
          <span className="block truncate text-xs font-medium">
            {byId.get(hit.threadId)?.title}
          </span>
          <span className="block truncate text-xs text-muted" title={hit.snippet}>
            {hit.snippet}
          </span>
        </button>
      ))}
    </section>
  );
}
