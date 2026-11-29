"use client";

import { useRef, useState } from "react";
import { Modal } from "@/components/ui/modal";
import { Spinner } from "@/components/ui/spinner";

interface GitHubPublishDialogProps {
  defaultRepoName: string;
  onPublish: (name: string, isPrivate: boolean, description: string) => void;
  onCancel: () => void;
  isCreating: boolean;
  error: string | null;
}

export function GitHubPublishDialog({
  defaultRepoName,
  onPublish,
  onCancel,
  isCreating,
  error,
}: GitHubPublishDialogProps) {
  const [repoName, setRepoName] = useState(defaultRepoName);
  const [isPrivate, setIsPrivate] = useState(true);
  const [description, setDescription] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <Modal
      title="Publish to GitHub"
      initialFocus={inputRef}
      onClose={() => !isCreating && onCancel()}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (repoName.trim() && !isCreating)
            onPublish(repoName.trim(), isPrivate, description.trim());
        }}
      >
        {/* Content */}
        <div className="px-5 py-4 space-y-4">
          {/* Repo name */}
          <div>
            <label htmlFor="github-repo-name" className="block text-xs text-muted mb-1.5">
              Repository name
            </label>
            <input
              id="github-repo-name"
              ref={inputRef}
              type="text"
              value={repoName}
              onChange={(e) => setRepoName(e.target.value)}
              placeholder="my-project"
              disabled={isCreating}
              className="w-full px-3 py-2 text-[13px] rounded-[8px] border border-border-dark bg-panel text-foreground outline-none focus:border-accent transition-colors disabled:opacity-50"
            />
          </div>

          {/* Visibility toggle */}
          <div>
            <span className="block text-xs text-muted mb-1.5">Visibility</span>
            <div className="flex rounded-[8px] border border-border-dark overflow-hidden">
              <button
                type="button"
                onClick={() => setIsPrivate(false)}
                disabled={isCreating}
                className={`flex-1 text-xs font-medium py-2 transition-colors ${
                  !isPrivate
                    ? "bg-primary text-primary-text"
                    : "bg-panel text-foreground hover:bg-subtle"
                } disabled:opacity-50`}
              >
                Public
              </button>
              <button
                type="button"
                onClick={() => setIsPrivate(true)}
                disabled={isCreating}
                className={`flex-1 text-xs font-medium py-2 border-l border-border-dark transition-colors ${
                  isPrivate
                    ? "bg-primary text-primary-text"
                    : "bg-panel text-foreground hover:bg-subtle"
                } disabled:opacity-50`}
              >
                Private
              </button>
            </div>
          </div>

          {/* Description */}
          <div>
            <label htmlFor="github-repo-description" className="block text-xs text-muted mb-1.5">
              Description (optional)
            </label>
            <input
              id="github-repo-description"
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="A short description..."
              disabled={isCreating}
              className="w-full px-3 py-2 text-[13px] rounded-[8px] border border-border-dark bg-panel text-foreground outline-none focus:border-accent transition-colors disabled:opacity-50"
            />
          </div>

          {/* Error */}
          {error && (
            <div
              role="alert"
              className="text-[12.5px] text-error max-h-32 overflow-auto wrap-anywhere bg-error-bg border border-[var(--danger-line)] rounded-[8px] px-3 py-2"
            >
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-border">
          <button
            type="button"
            onClick={onCancel}
            disabled={isCreating}
            className="btn btn-sm btn-secondary disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!repoName.trim() || isCreating}
            className="btn btn-sm btn-primary flex items-center gap-1.5 disabled:opacity-50"
          >
            {isCreating ? (
              <span role="status" className="inline-flex items-center gap-1.5">
                <Spinner className="size-3" />
                Publishing…
              </span>
            ) : (
              "Publish to GitHub"
            )}
          </button>
        </div>
      </form>
    </Modal>
  );
}
