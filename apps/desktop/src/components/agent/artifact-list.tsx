"use client";

import type { FileNode } from "@orchestratex/shared";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { platform } from "@tauri-apps/plugin-os";
import { useEffect, useMemo, useState } from "react";
import type { AgentThread, ThreadSummary } from "@/lib/agent/types";
import { findArtifactPaths } from "./artifact-paths";

function ArtifactPreview({ item, projectPath }: { item: ListedArtifact; projectPath: string }) {
  const [runScripts, setRunScripts] = useState(false);
  const [supported, setSupported] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    if (isTauri() && platform() !== "windows") {
      void invoke<boolean>("html_artifact_scripts_available")
        .then((value) => {
          if (active) setSupported(value);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, []);
  return (
    <div className="flex items-center gap-3 whitespace-nowrap text-xs">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={opening}
        onClick={() => {
          setOpening(true);
          setError(false);
          void invoke("open_html_artifact", {
            projectPath,
            path: item.path,
            threadId: item.threadId,
            runScripts: supported && runScripts,
          })
            .catch(() => setError(true))
            .finally(() => setOpening(false));
        }}
      >
        {opening ? "Opening…" : "Open preview"}
      </button>
      {supported && (
        <label className="flex items-center gap-1.5 text-muted">
          <input
            type="checkbox"
            checked={runScripts}
            onChange={(event) => setRunScripts(event.target.checked)}
          />{" "}
          Run scripts
        </label>
      )}
      {error && (
        <span role="alert" className="text-error">
          Couldn’t open preview.
        </span>
      )}
    </div>
  );
}

export type ListedArtifact = {
  path: string;
  threadId: string | null;
  threadTitle: string | null;
  workspacePath: string;
  time: number | null;
};

export function listArtifacts(
  files: FileNode[],
  threads: AgentThread[],
  projectPath: string,
): ListedArtifact[] {
  const entries = new Map<string, ListedArtifact>();
  const visit = (nodes: FileNode[]) => {
    for (const node of nodes) {
      if (node.type === "directory") visit(node.children ?? []);
      else if (node.path.startsWith(".orchestratex/artifacts/") && /\.html$/i.test(node.path)) {
        entries.set(JSON.stringify([projectPath, node.path]), {
          path: node.path,
          threadId: null,
          threadTitle: null,
          workspacePath: projectPath,
          time: null,
        });
      }
    }
  };
  visit(files);
  for (const thread of threads) {
    const workspacePath = thread.summary.workspacePath || projectPath;
    for (const message of thread.messages) {
      if (message.role !== "assistant") continue;
      for (const path of findArtifactPaths(message.parts, workspacePath)) {
        const key = JSON.stringify([workspacePath, path]);
        const previous = entries.get(key);
        if (!previous?.time || message.createdAt > previous.time)
          entries.set(key, {
            path,
            threadId: thread.summary.id,
            threadTitle: thread.summary.title,
            workspacePath,
            time: message.createdAt,
          });
      }
    }
  }
  return [...entries.values()].sort(
    (a, b) => (b.time ?? 0) - (a.time ?? 0) || a.path.localeCompare(b.path),
  );
}

export function ArtifactList({
  projectPath,
  activeThread,
}: {
  projectPath: string;
  activeThread: AgentThread | null;
}) {
  const [loaded, setLoaded] = useState<AgentThread[]>([]);
  const [files, setFiles] = useState<FileNode[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setLoaded([]);
    setFiles([]);
    setFailed(false);
    void (async () => {
      const [tree, summaries] = await Promise.allSettled([
        invoke<FileNode[]>("get_file_tree", { dir: projectPath }),
        invoke<ThreadSummary[]>("agent_list_threads", { projectPath }),
      ]);
      const threads = summaries.status === "fulfilled" ? summaries.value : [];
      const results = await Promise.allSettled(
        threads
          .filter((thread) => thread.id !== activeThread?.summary.id)
          .map((thread) =>
            invoke<AgentThread>("agent_load_thread", { projectPath, threadId: thread.id }),
          ),
      );
      if (!active) return;
      if (tree.status === "fulfilled") setFiles(tree.value);
      setLoaded(results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])));
      setFailed(
        tree.status === "rejected" ||
          summaries.status === "rejected" ||
          results.some((result) => result.status === "rejected"),
      );
    })();
    return () => {
      active = false;
    };
  }, [projectPath, activeThread?.summary.id]);
  const artifacts = useMemo(
    () => listArtifacts(files, activeThread ? [...loaded, activeThread] : loaded, projectPath),
    [files, loaded, activeThread, projectPath],
  );
  return (
    <div className="space-y-3">
      {artifacts.length === 0 && <p className="text-xs text-muted">No artifacts yet.</p>}
      {artifacts.map((item) => (
        <div key={JSON.stringify([item.workspacePath, item.path])} className="space-y-1">
          <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
            <span className="truncate font-medium" title={item.path}>
              {item.path.split("/").at(-1)}
            </span>
            <span className="shrink-0 text-muted">
              {item.time ? new Date(item.time).toLocaleString() : "Time unknown"}
            </span>
          </div>
          <p className="truncate text-xs text-muted">{item.threadTitle ?? "Project files"}</p>
          <ArtifactPreview item={item} projectPath={projectPath} />
        </div>
      ))}
      {failed && (
        <p role="status" className="text-xs text-error">
          Some chats could not be loaded.
        </p>
      )}
    </div>
  );
}
