"use client";

import { CaretDown, DotsThree } from "@phosphor-icons/react";
import { useCallback, useEffect, useState } from "react";
import { ContextMenu, type ContextMenuItem } from "@/components/ui/context-menu";

export function PdfViewOptions({
  fitMode,
  scale,
  compact = false,
  items,
}: {
  fitMode?: "width" | "page" | "custom";
  scale?: number;
  compact?: boolean;
  items: ContextMenuItem[];
}) {
  const [anchor, setAnchor] = useState<{ x: number; y: number; trigger: HTMLButtonElement } | null>(
    null,
  );
  const close = useCallback(() => setAnchor(null), []);
  useEffect(() => {
    if (!anchor) return;
    const dismiss = () => {
      anchor.trigger.focus();
      close();
    };
    window.addEventListener("resize", dismiss);
    return () => window.removeEventListener("resize", dismiss);
  }, [anchor, close]);
  const value =
    fitMode === "width"
      ? "Fit width"
      : fitMode === "page"
        ? "Fit page"
        : `${Math.round((scale ?? 1) * 100)}%`;

  return (
    <>
      <button
        type="button"
        className="btn-ghost inline-flex h-7 min-w-7 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-md px-1.5 text-xs"
        aria-label="PDF view options"
        title="PDF view options"
        aria-haspopup="menu"
        aria-expanded={Boolean(anchor)}
        onKeyDown={(event) => {
          if (!anchor && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            event.currentTarget.click();
          }
        }}
        onClick={(event) => {
          if (anchor) {
            close();
            return;
          }
          event.currentTarget.focus();
          const rect = event.currentTarget.getBoundingClientRect();
          setAnchor({ x: rect.right - 176, y: rect.bottom + 4, trigger: event.currentTarget });
        }}
      >
        <DotsThree
          className={fitMode ? (compact ? "size-4 @[410px]:hidden" : "hidden") : "size-4"}
          weight="bold"
          aria-hidden="true"
        />
        {fitMode && (
          <span
            className={
              compact
                ? "hidden items-center gap-1 @[410px]:inline-flex"
                : "inline-flex items-center gap-1"
            }
          >
            {value}
            <CaretDown className="size-3" aria-hidden="true" />
          </span>
        )}
      </button>
      {anchor && <ContextMenu {...anchor} items={items} onClose={close} compact />}
    </>
  );
}
