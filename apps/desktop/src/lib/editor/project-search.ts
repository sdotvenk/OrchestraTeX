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
  return Array.from(line.matchAll(pattern), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}
