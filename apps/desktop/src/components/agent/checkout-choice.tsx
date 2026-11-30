"use client";

import { Warning } from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import type { ThreadSummary } from "@/lib/agent/types";

interface CheckoutStorage {
  estimatedBytes: number | null;
  freeBytes: number | null;
  copyBytes: number | null;
}

export function useCheckoutStorage(projectPath?: string | null, threadId?: string) {
  const [storage, setStorage] = useState<CheckoutStorage>();
  useEffect(() => {
    if (!projectPath) return;
    let current = true;
    void invoke<CheckoutStorage>("agent_checkout_storage", { projectPath, threadId }).then(
      (value) => {
        if (current) setStorage(value);
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [projectPath, threadId]);
  return storage;
}

export function formatSize(bytes: number) {
  const units = ["B", "KB", "MB", "GB"];
  const unit = Math.min(3, Math.max(0, Math.floor(Math.log10(bytes || 1) / 3)));
  return `${(bytes / 1000 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[unit]}`;
}

export function CheckoutChip({ separate = false }: { separate?: boolean }) {
  return (
    <span className="inline-flex h-6 min-w-0 shrink items-center rounded-full border border-border bg-panel px-2 text-[11px] text-muted">
      <span className="truncate" title={separate ? "Separate copy" : "Main project"}>
        {separate ? "Separate copy" : "Main project"}
      </span>
    </span>
  );
}

export function CheckoutChoice({
  projectPath,
  parent,
  separate,
  onChange,
  compact = false,
}: {
  projectPath?: string | null;
  parent?: ThreadSummary;
  separate: boolean;
  onChange: (separate: boolean) => void;
  compact?: boolean;
}) {
  const inherited = Boolean(parent?.workspacePath);
  const storage = useCheckoutStorage(projectPath, inherited ? parent?.id : undefined);
  const lowSpace = storage?.freeBytes != null && storage.freeBytes < 8_000_000_000;
  const bytes = inherited ? storage?.copyBytes : storage?.estimatedBytes;

  return (
    <div className={compact ? "flex min-w-0 items-center gap-1" : "min-w-0 space-y-1"}>
      <select
        aria-label="Checkout"
        className={
          compact
            ? "h-7 max-w-full rounded-md border border-border bg-panel px-1 text-xs text-foreground"
            : "h-9 w-full rounded-lg border border-border-dark bg-panel px-2.5 text-sm text-foreground"
        }
        disabled={inherited}
        value={separate || inherited ? "copy" : "main"}
        onChange={(event) => onChange(event.target.value === "copy")}
      >
        {!inherited && <option value="main">Main project</option>}
        <option value="copy" disabled={!inherited && storage?.estimatedBytes == null}>
          Separate copy{bytes != null ? ` · ${inherited ? "" : "≈"}${formatSize(bytes)}` : ""}
        </option>
      </select>
      {!compact && !inherited && storage && storage.estimatedBytes == null && (
        <p className="text-xs text-muted">Save a Git commit to start a separate copy.</p>
      )}
      {lowSpace &&
        !inherited &&
        (compact ? (
          <span
            role="img"
            aria-label="Less than 8 GB free"
            title="Less than 8 GB free"
            className="shrink-0 text-warn"
          >
            <Warning className="size-3.5" aria-hidden="true" />
          </span>
        ) : (
          <p role="status" className="text-xs text-warn">
            Less than 8 GB free
          </p>
        ))}
    </div>
  );
}
