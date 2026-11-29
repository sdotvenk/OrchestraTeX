"use client";

export function ProposalPreviewControls({
  view,
  onView,
  onClose,
}: {
  view: "current" | "proposed";
  onView: (view: "current" | "proposed") => void;
  onClose: () => void;
}) {
  return (
    <div className="flex h-[var(--editor-toolbar-height)] shrink-0 items-center gap-2 border-b border-border bg-panel px-2">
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
      <button
        type="button"
        className="btn btn-ghost btn-sm ml-auto whitespace-nowrap"
        onClick={onClose}
      >
        Close preview
      </button>
    </div>
  );
}
