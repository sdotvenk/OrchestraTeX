"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/modal";
import { CheckoutChoice } from "./checkout-choice";

export function NewThreadDialog({
  projectPath,
  onClose,
  onCreate,
}: {
  projectPath: string;
  onClose: () => void;
  onCreate: (separateCopy: boolean) => Promise<void>;
}) {
  const [separate, setSeparate] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  return (
    <Modal title="New thread" className="max-w-sm" onClose={() => !pending && onClose()}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending) return;
          setPending(true);
          setError("");
          try {
            await onCreate(separate);
          } catch (cause) {
            setError(String(cause));
            setPending(false);
          }
        }}
      >
        <fieldset className="space-y-2 px-5 py-4" disabled={pending}>
          <legend className="sr-only">Thread checkout</legend>
          <CheckoutChoice projectPath={projectPath} separate={separate} onChange={setSeparate} />
          {error && (
            <p className="text-xs text-error" role="alert">
              {error}
            </p>
          )}
        </fieldset>
        <div className="flex justify-end gap-2 border-t border-border px-5 py-3">
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            disabled={pending}
            onClick={onClose}
          >
            Cancel
          </button>
          <button type="submit" className="btn btn-sm btn-primary" disabled={pending}>
            {pending ? "Creating…" : "Create thread"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
