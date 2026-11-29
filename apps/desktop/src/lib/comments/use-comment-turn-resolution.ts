"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef } from "react";
import type { CommentRegistry } from "./index";
import type { CommentTurnCompletion } from "./resolution";

type PendingDispatch = {
  projectPath: string;
  threadId: string;
  ids: ReadonlySet<string>;
  completion?: CommentTurnCompletion;
  saving?: boolean;
  retries?: number;
};

type SavedDispatch = { messageId: string; threadId: string; ids: string[] };

const dispatchKey = (project: string) => `orchestratex:comment-dispatches:${project}`;

export function readSavedCommentDispatches(project: string): SavedDispatch[] {
  const stored = localStorage.getItem(dispatchKey(project));
  return stored ? JSON.parse(stored) : [];
}

export function readTrackedCommentIds(project: string): ReadonlySet<string> {
  return new Set(readSavedCommentDispatches(project).flatMap(({ ids }) => ids));
}

export function saveCommentDispatch(project: string, messageId: string, dispatch?: SavedDispatch) {
  const remaining = readSavedCommentDispatches(project).filter(
    (item) => item.messageId !== messageId,
  );
  if (dispatch) remaining.push(dispatch);
  if (remaining.length) localStorage.setItem(dispatchKey(project), JSON.stringify(remaining));
  else localStorage.removeItem(dispatchKey(project));
}

export function useCommentTurnResolution(
  projectPath: string | null,
  registry: CommentRegistry | null,
  onError: (error: unknown) => void,
) {
  const pending = useRef(new Map<string, PendingDispatch>());
  const active = useRef({ projectPath, registry, onError });
  active.current = { projectPath, registry, onError };
  const subscription = useRef<Promise<() => void> | null>(null);

  const save = useCallback(async (dispatch: PendingDispatch) => {
    const { registry, projectPath } = active.current;
    const { completion } = dispatch;
    if (!registry || !completion || dispatch.saving || projectPath !== dispatch.projectPath) return;
    dispatch.saving = true;
    try {
      await registry.completeDispatch(completion, dispatch.ids);
      saveCommentDispatch(projectPath, completion.messageId);
      pending.current.delete(completion.messageId);
    } catch (error) {
      if (active.current.registry === registry) {
        if (!dispatch.retries) {
          dispatch.retries = 1;
          setTimeout(() => void save(dispatch), 1000);
        } else {
          active.current.onError(error);
        }
      }
    } finally {
      dispatch.saving = false;
      if (active.current.registry !== registry && active.current.projectPath === projectPath) {
        const next = pending.current.get(completion.messageId);
        if (next) void save(next);
      }
    }
  }, []);

  const complete = useCallback(
    (completion: CommentTurnCompletion) => {
      const dispatch = pending.current.get(completion.messageId);
      if (
        !dispatch ||
        dispatch.projectPath !== completion.projectPath ||
        dispatch.threadId !== completion.threadId ||
        dispatch.completion
      ) {
        return;
      }
      dispatch.completion = completion;
      void save(dispatch);
    },
    [save],
  );

  useEffect(() => {
    if (!isTauri()) return;
    const registered = listen<CommentTurnCompletion>("agent-review-turn-completed", ({ payload }) =>
      complete(payload),
    );
    subscription.current = registered;
    void registered.catch((error) => active.current.onError(error));
    return () => {
      subscription.current = null;
      void registered.then((unlisten) => unlisten()).catch(() => {});
    };
  }, [complete]);

  useEffect(() => {
    if (!registry || !projectPath || !subscription.current) return;
    const recover = async () => {
      await subscription.current;
      if (active.current.registry !== registry) return;
      for (const { messageId, threadId, ids } of readSavedCommentDispatches(projectPath)) {
        if (pending.current.has(messageId)) continue;
        pending.current.set(messageId, { projectPath, threadId, ids: new Set(ids) });
        void invoke<CommentTurnCompletion | null>("agent_review_receipt", {
          projectPath,
          threadId,
          messageId,
        })
          .then((receipt) => {
            if (receipt) complete(receipt);
          })
          .catch((error) => {
            const dispatch = pending.current.get(messageId);
            if (!dispatch?.completion) pending.current.delete(messageId);
            if (active.current.registry === registry) active.current.onError(error);
          });
      }
      for (const dispatch of pending.current.values()) {
        if (dispatch.projectPath === projectPath) void save(dispatch);
      }
    };
    void recover().catch((error) => {
      if (active.current.registry === registry) active.current.onError(error);
    });
  }, [projectPath, registry, save, complete]);

  const begin = async (messageId: string, threadId: string, ids: string[]) => {
    if (!subscription.current) throw new Error("Comment turn events are unavailable");
    await subscription.current;
    if (!projectPath || !registry || registry !== active.current.registry) {
      throw new Error("The project changed before the comments were sent");
    }
    pending.current.set(messageId, { projectPath, threadId, ids: new Set(ids) });
    try {
      saveCommentDispatch(projectPath, messageId, { messageId, threadId, ids });
      await registry.beginDispatch(ids, threadId, messageId);
    } catch (error) {
      pending.current.delete(messageId);
      saveCommentDispatch(projectPath, messageId);
      throw error;
    }
  };

  return { begin, complete };
}
