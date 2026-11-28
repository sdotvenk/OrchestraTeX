import { createSearchPattern, findLineMatches, type SearchOptions } from "./project-search";

self.onmessage = (
  event: MessageEvent<{
    path: string;
    text: string;
    query: string;
    options: SearchOptions;
    limit: number;
  }>,
) => {
  const { path, text, query, options, limit } = event.data;
  const pattern = createSearchPattern(query, options);
  const results: {
    path: string;
    line: number;
    text: string;
    matches: { start: number; end: number }[];
  }[] = [];
  if (pattern) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && results.length < limit; i++) {
      const line = lines[i] ?? "";
      const matches = findLineMatches(line, pattern);
      const nonEmptyMatches = matches.filter((match) => match.end > match.start);
      if (!nonEmptyMatches.length) continue;
      const start = Math.max(0, (nonEmptyMatches[0]?.start ?? 0) - 80);
      const end = Math.min(line.length, start + 200);
      results.push({
        path,
        line: i + 1,
        text: line.slice(start, end),
        matches: nonEmptyMatches
          .filter((match) => match.start < end)
          .map((match) => ({ start: match.start - start, end: Math.min(match.end, end) - start })),
      });
    }
  }
  self.postMessage(results);
};
