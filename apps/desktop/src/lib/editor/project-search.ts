export interface SearchOptions {
  regex: boolean;
  matchCase: boolean;
  wholeWord: boolean;
}

export function createSearchPattern(query: string, options: SearchOptions): RegExp | null {
  if (!query) return null;
  const source = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    options.wholeWord ? `\\b(?:${source})\\b` : source,
    options.matchCase ? "g" : "gi",
  );
}

export function findLineMatches(line: string, pattern: RegExp): { start: number; end: number }[] {
  pattern.lastIndex = 0;
  const matches: { start: number; end: number }[] = [];
  for (const match of line.matchAll(pattern)) {
    matches.push({ start: match.index, end: match.index + match[0].length });
    if (matches.length >= 100) break;
  }
  return matches;
}

export function searchProjectText(input: {
  path: string;
  text: string;
  query: string;
  options: SearchOptions;
  limit: number;
}) {
  const { path, text, query, options, limit } = input;
  const pattern = createSearchPattern(query, options);
  const results: {
    path: string;
    line: number;
    text: string;
    matches: { start: number; end: number }[];
  }[] = [];
  if (pattern) {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && results.length < Math.min(limit, 1000); i++) {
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
  return results;
}
