"use client";

import { useEffect, useState } from "react";
import {
  acceptReviewedMemory,
  ensureMemory,
  MEMORY_PATH,
  memoryEnabled,
  readMemory,
  saveMemoryProposal,
  setMemoryEnabled,
} from "@/lib/memory";

export function ProjectMemory({
  projectPath,
  onOpen,
}: {
  projectPath: string | null;
  onOpen?: (path: string) => void;
}) {
  const [review, setReview] = useState<{ project: string; memory: string | null } | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const update = () => setEnabled(projectPath ? memoryEnabled(projectPath) : false);
    update();
    window.addEventListener("orchestratex-memory-settings", update);
    return () => window.removeEventListener("orchestratex-memory-settings", update);
  }, [projectPath]);
  return (
    <div className="space-y-2 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!projectPath}
            onChange={(event) => {
              if (!projectPath) return;
              const checked = event.target.checked;
              setError("");
              if (!checked) {
                setMemoryEnabled(projectPath, false);
                return;
              }
              void ensureMemory(projectPath)
                .then(() => setMemoryEnabled(projectPath, true))
                .catch((err: unknown) => setError(String(err)));
            }}
          />{" "}
          Include project memory in new threads
        </label>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!projectPath || !onOpen}
          onClick={() => {
            if (!projectPath) return;
            setError("");
            void ensureMemory(projectPath)
              .then(() => onOpen?.(MEMORY_PATH))
              .catch((err: unknown) => setError(String(err)));
          }}
        >
          Project memory
        </button>
      </div>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        disabled={!projectPath}
        onClick={() => {
          if (!projectPath) return;
          setError("");
          void readMemory(projectPath)
            .then((memory) => setReview({ project: projectPath, memory }))
            .catch((err: unknown) => setError(String(err)));
        }}
      >
        Review memory for inclusion
      </button>
      {review && review.project === projectPath && (
        <div className="space-y-2">
          <textarea
            aria-label="Project memory contents"
            className="w-full h-40 bg-subtle"
            readOnly
            value={review.memory ?? "The memory file was removed."}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => {
              setError("");
              void acceptReviewedMemory(review.project, review.memory)
                .then(() => setReview(null))
                .catch((err: unknown) => setError(String(err)));
            }}
          >
            Accept project memory
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReview(null)}>
            Cancel
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}
    </div>
  );
}

export function MemoryProposal({
  projectPath,
  text,
  identity,
}: {
  projectPath: string | null;
  text: string;
  identity: string;
}) {
  const storageKey = `orchestratex:memory-proposal:${projectPath}:${identity}`;
  const [status, setStatus] = useState(() =>
    typeof window === "undefined" ? "" : (localStorage.getItem(storageKey) ?? ""),
  );
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(text);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const finish = (next: string) => {
    localStorage.setItem(storageKey, next);
    setStatus(next);
  };
  if (status) return <p className="text-xs text-muted">Memory suggestion {status}.</p>;
  return (
    <div className="my-2 rounded-lg border border-border bg-subtle p-3 text-xs space-y-2">
      <p className="font-semibold">Remember this?</p>
      {editing ? (
        <textarea
          aria-label="Edit memory suggestion"
          className="w-full rounded-lg border border-border bg-panel p-2"
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
      ) : (
        <p className="whitespace-pre-wrap">{value}</p>
      )}
      <div className="flex gap-2">
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!projectPath || !value.trim() || saving}
          onClick={() => {
            if (!projectPath) return;
            setSaving(true);
            setError("");
            void saveMemoryProposal(projectPath, value)
              .then(() => finish("accepted"))
              .catch((err: unknown) => setError(String(err)))
              .finally(() => setSaving(false));
          }}
        >
          Accept
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(!editing)}>
          {editing ? "Done" : "Edit"}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => finish("dismissed")}>
          Dismiss
        </button>
      </div>
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}
    </div>
  );
}
