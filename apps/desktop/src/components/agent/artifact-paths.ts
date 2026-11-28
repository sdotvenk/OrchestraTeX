import type { AgentPart } from "@/lib/agent/types";

/** Return only project-relative HTML paths; the backend must still validate every read. */
export function artifactPath(path: string, projectPath: string | null): string | null {
  if (!projectPath) return null;
  const root = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  let value = path.replace(/\\/g, "/");
  if (value.startsWith(`${root}/`)) value = value.slice(root.length + 1);
  else if (value.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  value = value.replace(/^\.\//, "");
  if (
    !/\.html$/i.test(value) ||
    value.split("/").some((segment) => !segment || segment === "." || segment === "..")
  )
    return null;
  return value;
}

export function findArtifactPaths(parts: AgentPart[], projectPath: string | null): string[] {
  const paths = new Set<string>();
  const add = (candidate: string, conventionOnly = false) => {
    const path = artifactPath(candidate, projectPath);
    if (path && (!conventionOnly || path.startsWith(".orchestratex/artifacts/"))) paths.add(path);
  };
  for (const part of parts) {
    if (part.type === "text") {
      for (const match of part.text.matchAll(/[^\s`"'<>()[\]{}]+\.html\b/gi)) add(match[0]);
    } else if (part.type === "tool" && part.status === "completed" && part.filePath) {
      add(part.filePath, true);
    }
  }
  return [...paths];
}
