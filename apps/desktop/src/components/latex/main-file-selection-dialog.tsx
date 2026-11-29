"use client";

import { CheckIcon, FileTextIcon } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { Modal } from "@/components/ui/modal";
import type { MainFileDetectionResult } from "@/lib/latex/types";
import { pathSync } from "@/lib/path";

interface MainFileSelectionDialogProps {
  open: boolean;
  detectionResult: MainFileDetectionResult;
  onSelect: (mainFile: string) => void;
  onCancel: () => void;
}

export function MainFileSelectionDialog({
  open,
  detectionResult,
  onSelect,
  onCancel,
}: MainFileSelectionDialogProps) {
  const [selected, setSelected] = useState<string | null>(
    detectionResult.main_file || detectionResult.tex_files[0] || null,
  );

  useEffect(() => {
    setSelected(detectionResult.main_file || detectionResult.tex_files[0] || null);
  }, [detectionResult]);

  if (!open) return null;

  return (
    <Modal
      title="Choose the main LaTeX file"
      description={detectionResult.message}
      onClose={onCancel}
      className="max-w-md"
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (selected) onSelect(selected);
        }}
      >
        {/* Content */}
        <div className="px-5 py-4 max-h-64 overflow-y-auto">
          {detectionResult.tex_files.length === 0 ? (
            <p className="text-[13px] text-muted py-4 text-center">
              No .tex files found in the project.
            </p>
          ) : (
            <div className="space-y-1">
              {detectionResult.tex_files.map((file) => {
                const isSelected = selected === file;
                const fileName = pathSync.basename(file);
                const isRecommended = file === detectionResult.main_file;

                return (
                  <button
                    type="button"
                    key={file}
                    aria-pressed={isSelected}
                    onClick={() => setSelected(file)}
                    className={`w-full text-left px-3 py-2 rounded-[8px] text-[13px] transition-colors flex items-center justify-between group ${
                      isSelected
                        ? "bg-accent-soft text-foreground-strong"
                        : "hover:bg-subtle text-foreground"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <FileTextIcon
                        className={`size-4 flex-shrink-0 ${isSelected ? "text-accent" : "text-muted-foreground"}`}
                      />
                      <span className="truncate font-medium">{fileName}</span>
                    </div>
                    <div className="flex items-center gap-2 flex-shrink-0">
                      {isRecommended && (
                        <span
                          className={`text-[11px] rounded-full px-2 py-0.5 font-medium ${
                            isSelected
                              ? "bg-primary-text/20 text-accent"
                              : "bg-success-bg text-success"
                          }`}
                        >
                          Recommended
                        </span>
                      )}
                      {isSelected && <CheckIcon className="size-4" />}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-5 py-4 border-t border-border">
          <p className="text-xs text-muted">
            {detectionResult.tex_files.length} file
            {detectionResult.tex_files.length !== 1 ? "s" : ""} found
          </p>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onCancel} className="btn btn-sm btn-secondary">
              Cancel
            </button>
            <button type="submit" disabled={!selected} className="btn btn-sm btn-primary">
              Use this file
            </button>
          </div>
        </div>
      </form>
    </Modal>
  );
}
