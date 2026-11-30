"use client";

import { useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { type DelegateDraft, delegateProviders } from "@/lib/agent/delegate-task";
import { formatModelDisplayName } from "@/lib/agent/model-display";
import type { ProviderStatus, ThreadSummary } from "@/lib/agent/types";
import { CheckoutChoice } from "./checkout-choice";

const field =
  "w-full min-w-0 rounded-lg border border-border-dark bg-panel px-2.5 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-accent";

export function DelegateDialog({
  parent,
  providers,
  loading,
  onClose,
  onDelegate,
}: {
  parent: ThreadSummary;
  providers: ProviderStatus[];
  loading: boolean;
  onClose: () => void;
  onDelegate: (draft: DelegateDraft) => Promise<void>;
}) {
  const [draft, setDraft] = useState<DelegateDraft>({
    providerId: "",
    model: "",
    reasoningEffort: "",
    title: "",
    prompt: "",
  });
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const providerRef = useRef<HTMLSelectElement>(null);
  const available = delegateProviders(providers);
  const provider = available.find((item) => item.id === draft.providerId);
  const model = provider?.models.find((item) => item.id === draft.model);
  const efforts = model?.supportedEffortLevels ?? [];
  const canSubmit = model && draft.prompt.trim() && (!efforts.length || draft.reasoningEffort);

  return (
    <Modal
      title="Delegate task"
      onClose={() => {
        if (!submittingRef.current) onClose();
      }}
      initialFocus={providerRef}
      className="max-w-md"
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (submittingRef.current) return;
          submittingRef.current = true;
          setSubmitting(true);
          setError("");
          try {
            await onDelegate(draft);
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
          } finally {
            submittingRef.current = false;
            setSubmitting(false);
          }
        }}
      >
        <fieldset disabled={submitting} className="min-w-0 space-y-3 px-5 py-4">
          <legend className="sr-only">Task and destination</legend>
          <p className="flex min-w-0 gap-2 text-xs text-muted">
            <span className="shrink-0">Parent thread</span>
            <span className="truncate font-medium text-foreground" title={parent.title}>
              {parent.title}
            </span>
          </p>
          <div className="grid grid-cols-2 items-start gap-3">
            <label className="grid min-w-0 gap-1 text-xs text-muted">
              Provider
              <select
                ref={providerRef}
                required
                className={`${field} h-9`}
                value={draft.providerId}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    providerId: event.target.value,
                    model: "",
                    reasoningEffort: "",
                  })
                }
              >
                <option value="" disabled>
                  {loading ? "Loading providers…" : "Choose provider"}
                </option>
                {available.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="grid min-w-0 gap-1 text-xs text-muted">
              Model
              <select
                required
                className={`${field} h-9`}
                disabled={!provider}
                value={draft.model}
                onChange={(event) =>
                  setDraft({ ...draft, model: event.target.value, reasoningEffort: "" })
                }
              >
                <option value="" disabled>
                  Choose model
                </option>
                {provider?.models.map((item) => (
                  <option key={item.id} value={item.id}>
                    {formatModelDisplayName(item.id, provider.models)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <CheckoutChoice
            projectPath={parent.projectPath}
            parent={parent}
            separate={Boolean(draft.separateCopy)}
            onChange={(separateCopy) => setDraft({ ...draft, separateCopy })}
          />
          {!loading && !available.length && (
            <p role="status" className="text-xs text-muted">
              No connected providers with available models.
            </p>
          )}
          {efforts.length > 0 && (
            <label className="grid gap-1 text-xs text-muted">
              Effort
              <select
                required
                className={`${field} h-9 capitalize`}
                value={draft.reasoningEffort}
                onChange={(event) => setDraft({ ...draft, reasoningEffort: event.target.value })}
              >
                <option value="" disabled>
                  Choose effort
                </option>
                {efforts.map((effort) => (
                  <option key={effort} value={effort}>
                    {effort}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="grid gap-1 text-xs text-muted">
            Title (optional)
            <input
              className={`${field} h-9`}
              value={draft.title}
              onChange={(event) => setDraft({ ...draft, title: event.target.value })}
            />
          </label>
          <label className="grid gap-1 text-xs text-muted">
            Task
            <textarea
              required
              rows={3}
              className={`${field} resize-y py-2`}
              value={draft.prompt}
              onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
            />
          </label>
          {error && (
            <p role="alert" className="wrap-anywhere text-xs text-error">
              {error}
            </p>
          )}
        </fieldset>
        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3">
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={onClose}
            disabled={submitting}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-sm btn-primary"
            disabled={submitting || !canSubmit}
          >
            {submitting ? "Delegating…" : "Delegate"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
