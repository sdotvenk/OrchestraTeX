"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { platform } from "@tauri-apps/plugin-os";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "@/components/ui/toast";

export function useSystemDictation(focus: () => void) {
  const [isMac, setIsMac] = useState(false);
  const [available, setAvailable] = useState(false);
  const [active, setActive] = useState(false);
  const pending = useRef(false);
  const session = useRef<AbortController | null>(null);
  const { toast } = useToast();

  useEffect(() => {
    const mac = isTauri() ? platform() === "macos" : /Mac/i.test(navigator.platform);
    setIsMac(mac);
    setAvailable(mac && isTauri());
    return () => session.current?.abort();
  }, []);

  const finish = useCallback(() => {
    session.current?.abort();
    session.current = null;
    setActive(false);
  }, []);

  const toggle = useCallback(async () => {
    if (!available || pending.current) return;
    pending.current = true;
    const stopping = session.current !== null;
    try {
      if (stopping) {
        await invoke("toggle_dictation");
        finish();
        return;
      }

      focus();
      const field = document.activeElement;
      const recording = new AbortController();
      session.current = recording;
      const options = { signal: recording.signal };

      // AppKit reports whether the responder accepted the action. WKWebView
      // has no public recording state, so follow the focused input session.
      field?.addEventListener("blur", finish, options);
      window.addEventListener("blur", finish, options);
      field?.addEventListener("compositionend", finish, options);
      field?.addEventListener(
        "input",
        (event) => {
          if (event instanceof InputEvent && event.inputType === "insertFromDictation") finish();
        },
        options,
      );
      window.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "Escape" && !event.isComposing) finish();
        },
        options,
      );

      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      if (recording.signal.aborted) return;
      await invoke("toggle_dictation");
      if (!recording.signal.aborted) setActive(true);
    } catch (error) {
      if (!stopping) finish();
      toast(String(error), "error");
    } finally {
      pending.current = false;
    }
  }, [available, finish, focus, toast]);

  const matchesShortcut = (
    event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "key" | "metaKey" | "shiftKey">,
  ) =>
    available &&
    event.shiftKey &&
    !event.altKey &&
    (isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) &&
    event.key.toLowerCase() === "d";

  const label = active ? "Stop dictation" : "Start dictation";
  const title = `${label} (${isMac ? "⌘⇧D" : "Ctrl+Shift+D"})`;
  const shortcut = isMac ? "Meta+Shift+D" : "Control+Shift+D";
  return { active, available, label, matchesShortcut, shortcut, title, toggle };
}
