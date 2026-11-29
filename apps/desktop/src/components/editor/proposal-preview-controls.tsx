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
    <div className="flex items-center gap-2 px-2 py-1 bg-panel border-b border-border">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-pressed={view === "current"}
        onClick={() => onView("current")}
      >
        Current
      </button>
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-pressed={view === "proposed"}
        onClick={() => onView("proposed")}
      >
        Proposed
      </button>
      <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={onClose}>
        Close proposal
      </button>
    </div>
  );
}
