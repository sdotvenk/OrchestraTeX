"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { platform } from "@tauri-apps/plugin-os";
import { useCallback, useEffect, useState } from "react";
import { useToast } from "@/components/ui/toast";

export function useSystemDictation(focus: () => void) {
  const [available, setAvailable] = useState(false);
  const { toast } = useToast();
  useEffect(() => {
    if (isTauri()) setAvailable(platform() === "macos");
  }, []);
  const start = useCallback(() => {
    focus();
    requestAnimationFrame(() => {
      void invoke("start_dictation").catch((error: unknown) => {
        toast(`Could not start dictation: ${String(error)}`, "error");
      });
    });
  }, [focus, toast]);
  return { available, start };
}
