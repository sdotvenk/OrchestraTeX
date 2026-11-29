import { getThreadFamily, threadLineageLabel, threadStatusLabel } from "@/lib/agent/thread-lineage";
import type { ThreadSummary } from "@/lib/agent/types";
import { ProviderIcon } from "./icons";

export function ThreadFamily({
  active,
  threads,
  onOpenThread,
}: {
  active: ThreadSummary;
  threads: ThreadSummary[];
  onOpenThread: (thread: ThreadSummary) => void;
}) {
  const { ancestors, children } = getThreadFamily(active, threads);
  const rows = [...ancestors, active, ...children];
  return (
    <ul aria-label="Thread family" className="space-y-0.5">
      {rows.map((thread, index) => {
        const current = thread.id === active.id;
        const depth = Math.min(index, ancestors.length + 1, 3);
        const kind = threadLineageLabel(thread);
        const content = (
          <>
            <ProviderIcon providerId={thread.providerId} className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={thread.title}>
              {thread.title}
            </span>
            {kind && <span className="shrink-0 text-[10px] text-muted">{kind}</span>}
            <span className="shrink-0 text-[10px] text-muted">{threadStatusLabel(thread)}</span>
          </>
        );
        const classes = "flex h-8 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs";
        return (
          <li key={thread.id} style={{ marginInlineStart: depth * 6 }}>
            {current ? (
              <span aria-current="true" className={`${classes} bg-accent-soft font-medium`}>
                {content}
              </span>
            ) : (
              <button
                type="button"
                className={`${classes} hover:bg-subtle`}
                onClick={() => onOpenThread(thread)}
              >
                {content}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
