import type { LaTeXSettings, LatexPreviewArtifact } from "./types";

/** Events from the live XeLaTeX engine (`latex-live-engine`). */
export type LiveEngineEvent =
  | { kind: "preparing" }
  | { kind: "ready" }
  | { kind: "page"; generation: number; page: number; ms: number }
  | { kind: "rollback"; generation: number; page: number }
  | { kind: "done"; generation: number; pages: number; ms: number }
  | { kind: "restarting"; reason: string }
  | { kind: "stopped"; reason: string | null }
  | {
      kind: "pdf";
      seq: number;
      revision: number;
      pages: number;
      freshPages: number;
      complete: boolean;
      ms: number;
    };

export const LIVE_ENGINE_EVENT = "latex-live-engine";
/** Coalesce keystrokes this close together into one edit. */
export const LIVE_ENGINE_EDIT_DELAY_MS = 25;
const ARTIFACT_PREFIX = "live-engine:";

/** The live engine typesets XeLaTeX documents built with default options. */
/**
 * Whether the built-in engine can preview these settings. With the "auto" compiler
 * it runs only when no TeX distribution is installed (Tectonic alone may be), so
 * documents written for pdfLaTeX keep their engine.
 */
export function liveEngineEligible(settings: LaTeXSettings, noInstalledTex = false): boolean {
  if (settings.liveEngine === false) return false;
  if (settings.shellEscape || settings.customArgs.length > 0 || settings.customCompilerPath)
    return false;
  return (
    settings.compiler === "xelatex" ||
    (settings.compiler === "auto" && noInstalledTex) ||
    (settings.compiler === "latexmk" && settings.latexmkEngine === "xelatex")
  );
}

export function liveEngineArtifactPath(seq: number): string {
  return `${ARTIFACT_PREFIX}${seq}`;
}

export function isLiveEngineArtifact(artifact: Pick<LatexPreviewArtifact, "path">): boolean {
  return artifact.path.startsWith(ARTIFACT_PREFIX);
}

/**
 * Live previews may trail the editor by a keystroke or two while the engine catches
 * up, so they are shown unless something newer is already on screen.
 */
export function canShowLiveArtifact(
  artifact: LatexPreviewArtifact,
  current: { projectPath: string | null; mainFile: string | null; displayedRevision: number },
): boolean {
  return (
    artifact.mode === "live" &&
    artifact.projectPath === current.projectPath &&
    artifact.mainFile === current.mainFile &&
    artifact.revision >= current.displayedRevision
  );
}

/** Project-relative path for an editor buffer, or null if it is outside the project. */
export function projectRelativePath(path: string, projectPath: string): string | null {
  const normalized = path.replaceAll("\\", "/");
  const root = projectPath.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  if (/^([a-zA-Z]:)?\//.test(normalized)) return null;
  return normalized.replace(/^\.\//, "");
}
