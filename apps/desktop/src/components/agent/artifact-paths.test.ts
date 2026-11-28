import { describe, expect, it } from "vitest";
import { artifactPath, findArtifactPaths } from "./artifact-paths";

describe("artifact paths", () => {
  it("restricts paths to HTML inside the current project", () => {
    expect(artifactPath("/project/a.html", "/project")).toBe("a.html");
    expect(artifactPath("../a.html", "/project")).toBeNull();
    expect(artifactPath("/project-other/a.html", "/project")).toBeNull();
    expect(artifactPath("https://example.com/a.html", "/project")).toBeNull();
    expect(artifactPath("a.pdf", "/project")).toBeNull();
  });
  it("resolves absolute artifacts against the thread's checkout", () => {
    const parts = [
      {
        type: "text" as const,
        id: "1",
        text: "`/worktrees/thread/report.html` `/project/main.html`",
      },
    ];
    expect(findArtifactPaths(parts, "/worktrees/thread")).toEqual(["report.html"]);
  });

  it("finds message references and completed artifact tool paths", () => {
    expect(
      findArtifactPaths(
        [
          { type: "text", id: "1", text: "See `draft.html` and `draft.html`." },
          {
            type: "tool",
            id: "2",
            callId: "2",
            tool: "write",
            status: "completed",
            input: {},
            filePath: "/project/.orchestratex/artifacts/plot.html",
          },
        ],
        "/project",
      ),
    ).toEqual(["draft.html", ".orchestratex/artifacts/plot.html"]);
  });
});
