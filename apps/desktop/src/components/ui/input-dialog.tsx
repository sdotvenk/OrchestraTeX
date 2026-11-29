"use client";

import { useRef, useState } from "react";
import { Modal } from "./modal";

interface InputDialogProps {
  title: string;
  placeholder?: string;
  defaultValue?: string;
  onConfirm: (value: string) => void;
  onCancel: () => void;
  validator?: (value: string) => string | null; // Returns error message or null
}

export function InputDialog({
  title,
  placeholder = "",
  defaultValue = "",
  onConfirm,
  onCancel,
  validator,
}: InputDialogProps) {
  const [value, setValue] = useState(defaultValue);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <Modal title={title} onClose={onCancel} initialFocus={inputRef}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const message = validator?.(value);
          if (message) {
            setError(message);
            return;
          }
          onConfirm(value);
        }}
      >
        <div className="px-5 py-4">
          <input
            ref={inputRef}
            type="text"
            aria-label={placeholder || title}
            aria-invalid={Boolean(error)}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setError(null);
            }}
            placeholder={placeholder}
            className="w-full rounded-lg border border-border-dark bg-panel px-3 py-2 text-[13px] text-foreground focus-visible:outline-2 focus-visible:outline-accent"
          />
          {error && (
            <p role="alert" className="mt-2 text-[12.5px] text-error">
              {error}
            </p>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-4">
          <button type="button" onClick={onCancel} className="btn btn-sm btn-secondary">
            Cancel
          </button>
          <button type="submit" className="btn btn-sm btn-primary">
            Confirm
          </button>
        </div>
      </form>
    </Modal>
  );
}
