"use client";

import { useState } from "react";

export function ProposalPreviewControls({
  view,
  onView,
  onClose,
  onAccept,
  onRevise,
  action = null,
  alreadyApplied = false,
}: {
  view: "current" | "proposed";
  onView: (view: "current" | "proposed") => void;
  onClose: () => void;
  onAccept?: () => void;
  onRevise?: (feedback: string) => void;
  action?: "accepting" | "revising" | null;
  alreadyApplied?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState("");
  return (
    <div className="flex h-[var(--editor-toolbar-height)] shrink-0 items-center gap-1 border-b border-border bg-panel px-2">
      {editing ? (
        <form
          className="flex min-w-0 flex-1 items-center gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (!feedback.trim()) return;
            onRevise?.(feedback.trim());
            setEditing(false);
          }}
        >
          <input
            aria-label="Revision feedback"
            placeholder="Describe what to change…"
            className="h-7 min-w-0 flex-1 rounded-md border border-border bg-panel px-2 text-xs"
            value={feedback}
            onChange={(event) => setFeedback(event.currentTarget.value)}
          />
          <button
            type="submit"
            className="btn btn-sm btn-secondary shrink-0"
            disabled={!feedback.trim()}
          >
            Send
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost shrink-0"
            onClick={() => setEditing(false)}
          >
            Cancel
          </button>
        </form>
      ) : (
        <>
          <fieldset
            aria-label="PDF versions"
            className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-sunken p-0.5"
          >
            {(["current", "proposed"] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={`btn btn-sm whitespace-nowrap ${view === option ? "btn-secondary" : "btn-ghost"}`}
                aria-pressed={view === option}
                onClick={() => onView(option)}
              >
                {option === "current" ? "Current" : "Proposed"}
              </button>
            ))}
          </fieldset>
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              className="btn btn-sm btn-secondary whitespace-nowrap"
              onClick={onAccept}
              disabled={!!action || alreadyApplied}
              title={
                alreadyApplied
                  ? "These edits are already in the main project"
                  : "Apply these changes to the main project"
              }
            >
              {action === "accepting" ? "Applying…" : "Accept"}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost whitespace-nowrap"
              disabled={!!action}
              onClick={() => setEditing(true)}
            >
              {action === "revising" ? "Revising…" : "Revise"}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost whitespace-nowrap"
              onClick={onClose}
              title="Discard this preview"
              disabled={action === "accepting"}
            >
              Drop
            </button>
          </div>
        </>
      )}
    </div>
  );
}
