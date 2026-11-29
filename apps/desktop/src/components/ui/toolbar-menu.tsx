"use client";

import { type ReactNode, useEffect, useId, useRef } from "react";

export interface ToolbarMenuItem {
  id: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export function ToolbarMenu({
  label,
  trigger,
  items,
  open,
  onOpenChange,
  align = "right",
  className = "",
  triggerClassName = "",
}: {
  label: string;
  trigger: ReactNode;
  items: ToolbarMenuItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  align?: "left" | "right";
  className?: string;
  triggerClassName?: string;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) menu.current?.querySelector("button")?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) {
        onOpenChange(false);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [open, onOpenChange]);

  const close = () => {
    onOpenChange(false);
    button.current?.focus();
  };

  return (
    <div ref={root} className={`relative flex ${className}`}>
      <button
        ref={button}
        type="button"
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (event.key !== "ArrowDown") return;
          event.preventDefault();
          onOpenChange(true);
        }}
        className={`inline-flex h-8 max-w-full items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-[13px] text-foreground hover:bg-subtle focus-visible:outline-2 focus-visible:outline-accent ${triggerClassName}`}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={menu}
          id={id}
          role="menu"
          aria-label={label}
          tabIndex={-1}
          className={`absolute top-full z-50 mt-2 max-h-[min(65vh,420px)] w-64 overflow-y-auto rounded-xl border border-border bg-panel p-1.5 shadow-[var(--shadow-2)] ${align === "right" ? "right-0" : "left-0"}`}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              close();
              return;
            }
            if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
            const index = buttons.indexOf(event.target as HTMLButtonElement);
            const offset = event.key === "ArrowDown" ? 1 : -1;
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : (index + offset + buttons.length) % buttons.length;
            buttons[next]?.focus();
          }}
        >
          {items.map(({ id: itemId, label: itemLabel, detail, icon, onSelect }) => (
            <button
              key={itemId}
              type="button"
              role="menuitem"
              tabIndex={-1}
              title={detail ? `${itemLabel} · ${detail}` : itemLabel}
              className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-subtle focus:bg-subtle focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              onClick={() => {
                close();
                onSelect();
              }}
            >
              {icon}
              <span className="min-w-0 flex-1 truncate">{itemLabel}</span>
              {detail && (
                <span className="max-w-[45%] shrink-0 truncate text-xs text-muted">{detail}</span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
