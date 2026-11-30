import { CaretDown } from "@phosphor-icons/react";
import { invoke } from "@tauri-apps/api/core";
import { type ReactNode, useId, useState } from "react";
import { type TurnBuild, turnBuildLabel } from "@/lib/agent/use-turn-builds";

function SourceLine({
  build,
  file,
  line,
  before,
  children,
}: {
  build: TurnBuild;
  file: string;
  line: number;
  before: boolean;
  children: ReactNode;
}) {
  const [source, setSource] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  return (
    <li className="min-w-0">
      <span className="wrap-anywhere">{children}</span>
      {file && line > 0 && (
        <button
          type="button"
          className="block max-w-full truncate text-left font-mono text-accent hover:underline"
          title={`${file}:${line}`}
          aria-expanded={source !== null}
          disabled={loading}
          onClick={() => {
            if (source !== null) {
              setSource(null);
              return;
            }
            setLoading(true);
            void invoke<string>("latex_turn_source", {
              projectPath: build.projectPath,
              threadId: build.threadId,
              messageId: build.messageId,
              file,
              line,
              before,
            })
              .then(setSource, () => setSource("Source is unavailable for this version."))
              .finally(() => setLoading(false));
          }}
        >
          {file}:{line}
        </button>
      )}
      {source !== null && (
        <pre className="mt-1 max-h-28 overflow-auto rounded-md bg-subtle p-2 font-mono">
          {source}
        </pre>
      )}
    </li>
  );
}

export function TurnBuildChip({
  build,
  initiallyOpen = false,
}: {
  build: TurnBuild;
  initiallyOpen?: boolean;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  const detailsId = useId();
  const { result, error } = build;
  const hasError =
    result && (!result.success || result.newIssues.some((item) => item.kind === "error"));
  const label = turnBuildLabel(build);
  if (!result && !error)
    return (
      <span role="status" className="text-xs text-muted">
        {label}
      </span>
    );
  const beforePages = result?.beforePages;
  const afterPages = result?.afterPages;
  const pageChange = beforePages != null && afterPages != null && beforePages !== afterPages;
  return (
    <div className="min-w-0 text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((value) => !value)}
        className={`inline-flex max-w-full cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md border border-border bg-panel px-2 py-1 font-medium hover:bg-subtle ${hasError ? "text-error" : "text-foreground"}`}
      >
        {label}
        <CaretDown aria-hidden="true" className="size-3 shrink-0 text-muted" />
      </button>
      <div
        id={detailsId}
        hidden={!expanded}
        className="mt-1.5 min-w-0 space-y-2 rounded-lg border border-border bg-panel p-2.5"
      >
        {error && <p className="wrap-anywhere text-muted">{error}</p>}
        {result && (
          <>
            {(["newIssues", "fixedIssues"] as const).map((group) => {
              const issues = result[group];
              if (!issues.length) return null;
              return (
                <div key={group}>
                  <p className="mb-1 font-medium">
                    {group === "newIssues" ? "New issues" : "Fixed issues"}
                  </p>
                  <ul className="space-y-1.5">
                    {issues.map((item) => (
                      <SourceLine
                        key={JSON.stringify([item.file, item.line, item.message])}
                        build={build}
                        file={item.file}
                        line={item.line}
                        before={group === "fixedIssues"}
                      >
                        {item.message}
                      </SourceLine>
                    ))}
                  </ul>
                </div>
              );
            })}
            {result.bibliography.length > 0 && (
              <div>
                <p className="mb-1 font-medium">Bibliography</p>
                <ul className="space-y-1.5">
                  {result.bibliography.map((entry) => (
                    <SourceLine
                      key={JSON.stringify([entry.file, entry.key])}
                      build={build}
                      file={entry.file}
                      line={entry.line}
                      before={entry.change === "removed"}
                    >
                      <span className="capitalize">{entry.change}</span>{" "}
                      <span className="font-mono">{entry.key}</span>
                    </SourceLine>
                  ))}
                </ul>
              </div>
            )}
            {pageChange && (
              <p>
                Pages {beforePages} → {afterPages}
              </p>
            )}
            {!pageChange &&
              !result.bibliography.length &&
              !result.newIssues.length &&
              !result.fixedIssues.length && (
                <p className="text-muted">
                  {result.success ? "No changes to report." : "The compiler did not finish."}
                </p>
              )}
          </>
        )}
      </div>
    </div>
  );
}
