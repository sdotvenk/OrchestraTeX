"use client";

import { useRef } from "react";
import { Modal } from "./modal";

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);

  return (
    <Modal title={title} description={message} onClose={onCancel} initialFocus={cancelRef}>
      <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-4">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          className="btn btn-sm btn-secondary"
        >
          {cancelLabel}
        </button>
        <button type="button" onClick={onConfirm} className="btn btn-sm btn-primary">
          {confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
