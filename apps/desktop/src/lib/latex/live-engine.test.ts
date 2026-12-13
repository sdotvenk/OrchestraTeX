import { describe, expect, it } from "vitest";
import {
  canShowLiveArtifact,
  isLiveEngineArtifact,
  liveEngineArtifactPath,
  liveEngineEligible,
  projectRelativePath,
} from "./live-engine";
import { DEFAULT_LATEX_SETTINGS, type LatexPreviewArtifact } from "./types";

describe("live engine", () => {
  it("runs only for plain XeLaTeX builds", () => {
    const xelatex = { ...DEFAULT_LATEX_SETTINGS, compiler: "xelatex" as const };
    expect(liveEngineEligible(xelatex)).toBe(true);
    expect(
      liveEngineEligible({
        ...DEFAULT_LATEX_SETTINGS,
        compiler: "latexmk",
        latexmkEngine: "xelatex",
      }),
    ).toBe(true);
    expect(liveEngineEligible({ ...DEFAULT_LATEX_SETTINGS, compiler: "pdflatex" })).toBe(false);
    expect(liveEngineEligible({ ...xelatex, shellEscape: true })).toBe(false);
    expect(liveEngineEligible({ ...xelatex, customArgs: ["-8bit"] })).toBe(false);
    expect(liveEngineEligible({ ...xelatex, liveEngine: false })).toBe(false);
    expect(liveEngineEligible(DEFAULT_LATEX_SETTINGS)).toBe(false);
    expect(liveEngineEligible(DEFAULT_LATEX_SETTINGS, true)).toBe(true);
    expect(liveEngineEligible({ ...DEFAULT_LATEX_SETTINGS, compiler: "pdflatex" }, true)).toBe(
      false,
    );
  });

  it("shows live previews unless something newer is on screen", () => {
    const artifact: LatexPreviewArtifact = {
      path: liveEngineArtifactPath(3),
      projectPath: "/p",
      mainFile: "main.tex",
      mode: "live",
      revision: 5,
      editedAt: null,
      startedAt: 0,
    };
    expect(isLiveEngineArtifact(artifact)).toBe(true);
    expect(isLiveEngineArtifact({ path: "/p/.orchestratex-build-1/main.pdf" })).toBe(false);
    const current = { projectPath: "/p", mainFile: "main.tex", displayedRevision: 5 };
    expect(canShowLiveArtifact(artifact, current)).toBe(true);
    expect(canShowLiveArtifact(artifact, { ...current, displayedRevision: 6 })).toBe(false);
    expect(canShowLiveArtifact(artifact, { ...current, mainFile: "other.tex" })).toBe(false);
  });

  it("sends project-relative paths", () => {
    expect(projectRelativePath("sections/a.tex", "/p")).toBe("sections/a.tex");
    expect(projectRelativePath("/p/sections/a.tex", "/p/")).toBe("sections/a.tex");
    expect(projectRelativePath("C:\\p\\a.tex", "C:\\p")).toBe("a.tex");
    expect(projectRelativePath("/elsewhere/a.tex", "/p")).toBeNull();
  });
});
