import { describe, expect, it } from "vitest";
import type { AgentThread } from "@/lib/agent/types";
import { listArtifacts } from "./artifact-list";

describe("artifact list", () => {
  it("combines project files with thread references, deduplicates, and keeps workspaces separate", () => {
    const threads = [
      {
        summary: { id: "one", title: "Draft", workspacePath: "/project" },
        messages: [
          {
            role: "assistant",
            createdAt: 42,
            parts: [
              { type: "text", text: "See .orchestratex/artifacts/chart.html and notes.html" },
            ],
          },
        ],
      },
      {
        summary: { id: "two", title: "Branch", workspacePath: "/branch" },
        messages: [
          {
            role: "assistant",
            createdAt: 50,
            parts: [{ type: "text", text: "See .orchestratex/artifacts/chart.html" }],
          },
        ],
      },
    ] as AgentThread[];
    const result = listArtifacts(
      [
        {
          name: ".orchestratex",
          path: ".orchestratex",
          type: "directory",
          children: [
            {
              name: "artifacts",
              path: ".orchestratex/artifacts",
              type: "directory",
              children: [
                { name: "chart.html", path: ".orchestratex/artifacts/chart.html", type: "file" },
                { name: "readme.txt", path: ".orchestratex/artifacts/readme.txt", type: "file" },
              ],
            },
          ],
        },
      ],
      threads,
      "/project",
    );
    expect(result.map(({ path, threadTitle }) => [path, threadTitle])).toEqual([
      [".orchestratex/artifacts/chart.html", "Branch"],
      [".orchestratex/artifacts/chart.html", "Draft"],
      ["notes.html", "Draft"],
    ]);
  });
  it("returns an empty list for an empty project", () => {
    expect(listArtifacts([], [], "/project")).toEqual([]);
  });
});
