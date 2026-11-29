"use client";

import { useRef } from "react";

export const SCORE_DOCK_MIN_HEIGHT = 128;
export const SCORE_DOCK_DEFAULT_HEIGHT = 200;
export const SCORE_DOCK_MAX_HEIGHT = 480;

export function ChatScoreDock({
  open,
  height,
  maxHeight,
  onHeightChange,
  contentRef,
}: {
  open: boolean;
  height: number;
  maxHeight: number;
  onHeightChange: (height: number) => void;
  contentRef: (element: HTMLDivElement | null) => void;
}) {
  const drag = useRef<{ pointerId: number; y: number; height: number } | null>(null);
  const visibleHeight = Math.min(height, maxHeight);
  const resize = (next: number) =>
    onHeightChange(Math.max(SCORE_DOCK_MIN_HEIGHT, Math.min(maxHeight, next)));

  return (
    <section
      id="chat-score-dock"
      aria-label="Agent activity"
      hidden={!open}
      className="ox-frame relative shrink-0 overflow-hidden"
      style={{ height: visibleHeight }}
    >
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
        className="group absolute inset-x-0 top-0 z-10 grid h-3 cursor-row-resize touch-none place-items-center focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointerId: event.pointerId, y: event.clientY, height: visibleHeight };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointerId === event.pointerId) resize(start.height + start.y - event.clientY);
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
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
      <div
        id="chat-score-dock-content"
        ref={contentRef}
        className="mt-3 h-[calc(100%-0.75rem)] overflow-auto"
      />
    </section>
  );
}
