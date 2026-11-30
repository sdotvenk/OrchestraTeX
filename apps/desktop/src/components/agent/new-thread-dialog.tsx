"use client";

import { useState } from "react";
import { Modal } from "@/components/ui/modal";
import { selectedHandoffAttachments, type ThreadHandoff } from "@/lib/agent/thread-seed";
import type { AttachmentInput } from "@/lib/agent/types";
import { attachmentInputSize, attachmentLimitError, supportsAttachment } from "./attachment-limits";
import { CheckoutChoice } from "./checkout-choice";

export function NewThreadDialog({
  projectPath,
  onClose,
  handoff,
  onCreate,
}: {
  projectPath: string;
  onClose: () => void;
  handoff?: ThreadHandoff;
  onCreate: (separateCopy: boolean, attachments: AttachmentInput[]) => Promise<void>;
}) {
  const [separate, setSeparate] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [selectedAttachments, setSelectedAttachments] = useState<Set<string>>(() => new Set());
  const candidates = handoff?.attachments ?? [];
  const attachments = selectedHandoffAttachments(candidates, selectedAttachments);
  const limitError = attachmentLimitError(
    0,
    attachments.map((input) => ({
      mime: input.mime,
      size: attachmentInputSize(input),
    })),
  );
  return (
    <Modal title="New thread" className="max-w-sm" onClose={() => !pending && onClose()}>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || limitError) return;
          setPending(true);
          setError("");
          try {
            await onCreate(separate, attachments);
          } catch (cause) {
            setError(String(cause));
            setPending(false);
          }
        }}
      >
        <fieldset className="space-y-2 px-5 py-4" disabled={pending}>
          <legend className="sr-only">Thread checkout</legend>
          <CheckoutChoice projectPath={projectPath} separate={separate} onChange={setSeparate} />
          {handoff && candidates.length > 0 && (
            <fieldset className="space-y-1">
              <legend className="py-1 text-xs font-medium text-foreground">
                Attachments to carry over
              </legend>
              <div className="max-h-40 overflow-y-auto rounded-lg border border-border p-1">
                {candidates.map(({ id, input }) => (
                  <label
                    key={id}
                    className="flex h-7 items-center gap-2 rounded px-2 text-xs hover:bg-subtle"
                  >
                    <input
                      type="checkbox"
                      className="accent-accent"
                      checked={selectedAttachments.has(id)}
                      disabled={!supportsAttachment(handoff.providerId, input.mime)}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelectedAttachments((previous) => {
                          const next = new Set(previous);
                          if (checked) next.add(id);
                          else next.delete(id);
                          return next;
                        });
                      }}
                    />
                    <span className="truncate font-mono" title={input.filename}>
                      {input.filename}
                    </span>
                    {!supportsAttachment(handoff.providerId, input.mime) && (
                      <span className="ml-auto shrink-0 text-muted">Unavailable</span>
                    )}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          {(error || limitError) && (
            <p className="text-xs text-error" role="alert">
              {error || limitError}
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
          <button
            type="submit"
            className="btn btn-sm btn-primary"
            disabled={pending || Boolean(limitError)}
          >
            {pending ? (handoff ? "Preparing summary…" : "Creating…") : "Create thread"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
