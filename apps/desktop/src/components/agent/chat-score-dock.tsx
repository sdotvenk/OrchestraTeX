"use client";

import { CaretDownIcon } from "@phosphor-icons/react";
import { useRef } from "react";

export const SCORE_DOCK_MIN_HEIGHT = 128;
export const SCORE_DOCK_DEFAULT_HEIGHT = 200;
export const SCORE_DOCK_MAX_HEIGHT = 480;
/** Dragging this far below the minimum height minimizes the tray, like a sheet. */
export const SCORE_DOCK_COLLAPSE_OVERSHOOT = 48;

export function ChatScoreDock({
  open,
  height,
  maxHeight,
  onHeightChange,
  onMinimize,
  contentRef,
}: {
  open: boolean;
  height: number;
  maxHeight: number;
  onHeightChange: (height: number) => void;
  onMinimize: () => void;
  contentRef: (element: HTMLDivElement | null) => void;
}) {
  const drag = useRef<{
    pointerId: number;
    y: number;
    height: number;
    collapse: boolean;
  } | null>(null);
  const visibleHeight = Math.min(height, maxHeight);
  const clamp = (next: number) => Math.max(SCORE_DOCK_MIN_HEIGHT, Math.min(maxHeight, next));
  const resize = (next: number) => onHeightChange(clamp(next));

  return (
    <section
      id="chat-score-dock"
      aria-label="Agent activity"
      hidden={!open}
      className="ox-frame relative flex shrink-0 flex-col overflow-hidden"
      style={{ height: visibleHeight }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        onMinimize();
      }}
    >
      <div className="relative flex h-5 shrink-0 items-stretch">
        {/* biome-ignore lint/a11y/useSemanticElements: An interactive splitter requires the separator role. */}
        <div
          role="separator"
          aria-label="Resize Score"
          aria-controls="chat-score-dock-content"
          aria-orientation="horizontal"
          aria-valuemin={SCORE_DOCK_MIN_HEIGHT}
          aria-valuemax={maxHeight}
          aria-valuenow={visibleHeight}
          aria-valuetext={`${visibleHeight} pixels`}
          tabIndex={0}
          title="Drag to resize, double-click or drag down to minimize"
          className="group grid flex-1 cursor-row-resize touch-none place-items-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          onPointerDown={(event) => {
            if (event.button !== 0 || drag.current) return;
            event.currentTarget.focus();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              pointerId: event.pointerId,
              y: event.clientY,
              height: visibleHeight,
              collapse: false,
            };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (start?.pointerId !== event.pointerId) return;
            const next = start.height + start.y - event.clientY;
            start.collapse = next < SCORE_DOCK_MIN_HEIGHT - SCORE_DOCK_COLLAPSE_OVERSHOOT;
            resize(next);
          }}
          onPointerUp={(event) => {
            const start = drag.current;
            if (start?.pointerId === event.pointerId && start.collapse) onMinimize();
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onDoubleClick={onMinimize}
          onKeyDown={(event) => {
            let next = visibleHeight;
            if (event.key === "ArrowUp") next += 16;
            else if (event.key === "ArrowDown") next -= 16;
            else if (event.key === "Home") next = SCORE_DOCK_MIN_HEIGHT;
            else if (event.key === "End") next = maxHeight;
            else return;
            event.preventDefault();
            resize(next);
          }}
        >
          <span
            aria-hidden="true"
            className="h-0.5 w-8 rounded-full bg-border-dark group-hover:bg-accent"
          />
        </div>
        <button
          type="button"
          className="absolute top-0.5 right-1.5 grid size-5 place-items-center rounded-md text-muted hover:bg-subtle hover:text-foreground focus-visible:outline-2 focus-visible:outline-accent"
          aria-label="Minimize Score"
          aria-controls="chat-score-dock"
          title="Minimize Score (Esc)"
          onClick={onMinimize}
        >
          <CaretDownIcon className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      <div id="chat-score-dock-content" ref={contentRef} className="min-h-0 flex-1 overflow-auto" />
    </section>
  );
}
