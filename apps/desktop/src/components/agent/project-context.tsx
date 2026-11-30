"use client";

import { SlidersHorizontal, X } from "@phosphor-icons/react";
import * as Dialog from "@radix-ui/react-dialog";
import { listen } from "@tauri-apps/api/event";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Switch } from "@/components/ui/switch";
import type { AgentThread } from "@/lib/agent/types";
import {
  acceptContextFile,
  discardContextChanges,
  INSTRUCTIONS_PATH,
  MEMORY_HEADER,
  MEMORY_PATH,
  memoryEnabled,
  parseMemoryProposals,
  readContextFile,
  saveContextFile,
  saveMemoryProposal,
  setMemoryEnabled,
} from "@/lib/memory";

import { ensureProjectReadme } from "@/lib/project-data/readme";
import { ArtifactList } from "./artifact-list";

type ContextPath = typeof INSTRUCTIONS_PATH | typeof MEMORY_PATH;
type ContextFile = Awaited<ReturnType<typeof readContextFile>>;

function changedLines(previous: string | null, current: string | null) {
  const before = previous?.split("\n") ?? [];
  const after = current?.split("\n") ?? [];
  let start = 0;
  let end = 0;
  const sharedLength = Math.min(before.length, after.length);
  while (start < sharedLength && before[start] === after[start]) start++;
  while (end < sharedLength - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  return {
    before: before.slice(start, before.length - end).join("\n"),
    after: after.slice(start, after.length - end).join("\n"),
  };
}

function ContextField({
  title,
  file,
  busy,
  onSave,
  onUse,
  onDiscard,
  control,
}: {
  title: string;
  file: ContextFile | undefined;
  busy: boolean;
  onSave: (content: string) => void;
  onUse: () => void;
  onDiscard: () => void;
  control?: ReactNode;
}) {
  const id = useId();
  const [draft, setDraft] = useState<{ base: string | null; text: string }>();
  const value = draft && draft.base === file?.current ? draft.text : (file?.current ?? "");
  const changes = file?.needsReview ? changedLines(file.previous, file.current) : null;

  return (
    <section className="space-y-2">
      <div className="flex h-7 items-center justify-between gap-2">
        <h3 id={id} className="text-sm font-medium text-foreground-strong">
          {title}
        </h3>
        {control}
      </div>
      {changes && file ? (
        <div className="space-y-2">
          <div className="max-h-36 overflow-y-auto rounded-lg border border-border text-xs">
            <div className="bg-error-bg px-3 py-2">
              <p className="font-medium">Before</p>
              <p className="whitespace-pre-wrap break-words">{changes.before || "—"}</p>
            </div>
            <div className="border-t border-border bg-success-bg px-3 py-2">
              <p className="font-medium">After</p>
              <p className="whitespace-pre-wrap break-words">{changes.after || "—"}</p>
            </div>
          </div>
          {file.previous === null && file.current !== null && (
            <p className="text-xs text-muted">
              Discard clears the file when no earlier copy is available.
            </p>
          )}
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={onUse}
            >
              Use changes
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={onDiscard}
            >
              Discard
            </button>
          </div>
        </div>
      ) : (
        <>
          <textarea
            aria-labelledby={id}
            rows={3}
            disabled={!file || busy}
            className="block w-full resize-y rounded-lg border border-border bg-panel px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-accent"
            value={value}
            onChange={(event) => file && setDraft({ base: file.current, text: event.target.value })}
          />
          {file && value !== (file.current ?? "") && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() => onSave(value)}
            >
              Save {title === "Project memory" ? "memory" : "instructions"}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function proposalKey(project: string, identity: string) {
  return `orchestratex:memory-proposal:${project}:${identity}`;
}

export function ProjectContext({
  projectPath,
  thread,
}: {
  projectPath: string;
  thread: AgentThread | null;
}) {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [files, setFiles] = useState<Partial<Record<ContextPath, ContextFile>>>({});
  const [readError, setReadError] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [resolved, setResolved] = useState<string[]>([]);
  const refreshVersion = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++refreshVersion.current;
    const [instructions, memory] = await Promise.allSettled([
      readContextFile(projectPath, INSTRUCTIONS_PATH),
      readContextFile(projectPath, MEMORY_PATH),
    ]);
    if (refreshVersion.current !== version) return;
    setFiles({
      [INSTRUCTIONS_PATH]: instructions.status === "fulfilled" ? instructions.value : undefined,
      [MEMORY_PATH]: memory.status === "fulfilled" ? memory.value : undefined,
    });
    setReadError(instructions.status === "rejected" || memory.status === "rejected");
  }, [projectPath]);

  useEffect(() => {
    void ensureProjectReadme(projectPath).catch(() => {});
    setEnabled(memoryEnabled(projectPath));
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    const unlisten = listen<{ path: string }>("file-changed", ({ payload }) => {
      if (
        payload.path === MEMORY_PATH ||
        payload.path === INSTRUCTIONS_PATH ||
        payload.path === ".orchestratex"
      )
        void refresh();
    });
    void unlisten.catch(() => {});
    return () => {
      refreshVersion.current++;
      window.removeEventListener("focus", onFocus);
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [projectPath, refresh]);

  const proposals = useMemo(
    () =>
      (thread?.messages ?? []).flatMap((message) =>
        message.role === "assistant" &&
        !(message === thread?.messages.at(-1) && thread.summary.status === "running")
          ? message.parts.flatMap((part) =>
              part.type === "text"
                ? parseMemoryProposals(part.text).flatMap((segment) =>
                    segment.type === "proposal" && segment.text
                      ? [{ text: segment.text, id: `${message.id}:${part.id}:${segment.offset}` }]
                      : [],
                  )
                : [],
            )
          : [],
      ),
    [thread?.messages, thread?.summary.status],
  );
  const suggestions =
    enabled === null
      ? []
      : proposals.filter(
          ({ id }) => !resolved.includes(id) && !localStorage.getItem(proposalKey(projectPath, id)),
        );
  const resolve = (id: string, status: "accepted" | "dismissed") => {
    localStorage.setItem(proposalKey(projectPath, id), status);
    setResolved((previous) => [...previous, id]);
  };
  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(String(err));
    } finally {
      await refresh();
      setBusy(false);
    }
  };
  const needsReview = files[MEMORY_PATH]?.needsReview || files[INSTRUCTIONS_PATH]?.needsReview;
  const attention = needsReview
    ? "Changes to review"
    : suggestions.length > 0
      ? "Memory suggestions"
      : "";
  const switchId = useId();

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setError("");
          void refresh();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button
          type="button"
          className="btn btn-ghost btn-sm relative shrink-0 gap-1 whitespace-nowrap pr-3 text-muted"
          aria-label={attention ? `Context, ${attention.toLowerCase()}` : "Context"}
          title={attention || "Project context"}
        >
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          Context
          {attention && (
            <span
              className="absolute top-1 right-1 size-1.5 rounded-full bg-accent"
              aria-hidden="true"
            />
          )}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[9999] bg-shadow/35" />
        <Dialog.Content
          aria-describedby={undefined}
          className="fixed top-1/2 left-1/2 z-[10000] flex max-h-[calc(100dvh-2rem)] w-[min(30rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col rounded-xl border border-border bg-panel"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3">
            <Dialog.Title className="text-base font-semibold text-foreground-strong">
              Project context
            </Dialog.Title>
            <Dialog.Close className="btn btn-ghost btn-sm" aria-label="Close project context">
              <X className="size-4" aria-hidden="true" />
            </Dialog.Close>
          </div>
          <div className="space-y-4 overflow-y-auto px-5 py-4">
            {([INSTRUCTIONS_PATH, MEMORY_PATH] as const).map((path) => {
              const file = files[path];
              return (
                <ContextField
                  key={path}
                  title={path === MEMORY_PATH ? "Project memory" : "Project instructions"}
                  file={file}
                  busy={busy}
                  onSave={(content) =>
                    file &&
                    void run(() => saveContextFile(projectPath, path, file.current, content))
                  }
                  onUse={() =>
                    file && void run(() => acceptContextFile(projectPath, path, file.current))
                  }
                  onDiscard={() =>
                    file && void run(() => discardContextChanges(projectPath, path, file.current))
                  }
                  control={
                    path === MEMORY_PATH && (
                      <div className="flex items-center gap-2">
                        <label htmlFor={switchId} className="text-xs text-muted">
                          Use in new chats
                        </label>
                        <Switch
                          id={switchId}
                          checked={enabled === true}
                          disabled={busy || !file}
                          onCheckedChange={(next) =>
                            void run(async () => {
                              if (next && file?.current === null && !file.needsReview)
                                await saveContextFile(
                                  projectPath,
                                  MEMORY_PATH,
                                  null,
                                  MEMORY_HEADER,
                                );
                              setMemoryEnabled(projectPath, next);
                              setEnabled(next);
                            })
                          }
                        />
                      </div>
                    )
                  }
                />
              );
            })}
            <section className="space-y-2 border-t border-border pt-3">
              <h3 className="text-sm font-medium text-foreground-strong">Artifacts</h3>
              {open && <ArtifactList projectPath={projectPath} activeThread={thread} />}
            </section>
            {suggestions.length > 0 && (
              <section className="space-y-2 border-t border-border pt-3">
                <h3 className="text-sm font-medium text-foreground-strong">Memory suggestions</h3>
                {suggestions.map(({ id, text }) => (
                  <div key={id} className="space-y-2 rounded-lg border border-border bg-subtle p-3">
                    <p className="whitespace-pre-wrap break-words text-xs">{text}</p>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy || !files[MEMORY_PATH] || files[MEMORY_PATH].needsReview}
                        onClick={() =>
                          void run(async () => {
                            await saveMemoryProposal(projectPath, text);
                            resolve(id, "accepted");
                          })
                        }
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        onClick={() => resolve(id, "dismissed")}
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                ))}
              </section>
            )}
            {(error || readError) && (
              <div className="space-y-1 text-xs text-error">
                <p role="alert">
                  {error
                    ? "Couldn’t save project context. Try again."
                    : "Couldn’t read project context."}
                </p>
                {error && (
                  <details>
                    <summary className="cursor-pointer">Error details</summary>
                    <p className="wrap-anywhere">{error}</p>
                  </details>
                )}
                {readError && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void refresh()}
                  >
                    Try again
                  </button>
                )}
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
