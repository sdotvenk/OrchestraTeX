import { GitFork, LockSimpleIcon, UserIcon } from "@phosphor-icons/react";
import { memo, useMemo, useState } from "react";
import { ProviderIcon } from "@/components/agent/icons";
import { formatProviderDisplayName } from "@/lib/agent/model-display";
import { capScoreLanes, type ScoreLane, type ScoreMark } from "@/lib/agent/score";
import { VOICE_COLORS } from "@/lib/editor/voice-colors";

function MarkGlyph({ kind, color }: { kind: ScoreMark["kind"]; color: string }) {
  if (kind === "read") {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <rect
          x="1"
          y="1"
          width="8"
          height="8"
          fill="var(--panel)"
          stroke={color}
          strokeWidth="1.5"
        />
      </svg>
    );
  }
  if (kind === "compile") {
    return (
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
        <path d="M5 0.5L9.5 5 5 9.5 0.5 5z" fill={color} />
      </svg>
    );
  }
  if (kind === "orchestration") {
    return <GitFork aria-hidden="true" className="size-3" />;
  }
  if (kind === "wait") {
    return <LockSimpleIcon aria-hidden="true" className="size-3" />;
  }
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      <circle cx="5" cy="5" r="4" fill={color} />
    </svg>
  );
}

const MARK_LABEL: Record<ScoreMark["kind"], string> = {
  read: "Read",
  edit: "Edit",
  compile: "Build",
  wait: "Approval or question",
  orchestration: "Agent orchestration",
};

function markDetails(lane: ScoreLane, mark: ScoreMark) {
  return [
    lane.title,
    lane.provider === "you" ? null : formatProviderDisplayName(lane.provider),
    mark.toolTitle ?? MARK_LABEL[mark.kind],
    mark.toolStatus === "error" ? "Failed" : mark.toolStatus,
    mark.waitState === "waiting" ? "Waiting" : mark.waitState,
    mark.filePath,
    mark.lines && `Lines ${mark.lines}`,
    new Date(mark.at).toLocaleTimeString(),
  ]
    .filter(Boolean)
    .join(" · ");
}

export const ScoreDrawer = memo(function ScoreDrawer({
  lanes,
  start,
  end,
  onMark,
  pendingApprovals,
  chat = false,
}: {
  lanes: readonly ScoreLane[];
  chat?: boolean;
  start: number;
  end: number;
  onMark: (mark: ScoreMark) => void;
  pendingApprovals?: Record<string, { label: string; onAllow: () => void }>;
}) {
  const [expandedMark, setExpandedMark] = useState<string | null>(null);
  const visibleLanes = useMemo(() => capScoreLanes(lanes), [lanes]);
  const row = chat ? "h-8" : "h-[26px]";
  const label = chat ? "w-[clamp(9rem,40%,14rem)]" : "w-[200px]";
  const span = Math.max(1, end - start);

  const position = (mark: ScoreMark) =>
    Math.max(0, Math.min(100, ((mark.at - start) / span) * 100));
  const timeline = visibleLanes.map((lane) => {
    const groups: ScoreMark[][] = [];
    for (const mark of lane.marks) {
      const last = groups.at(-1);
      const first = last?.[0];
      if (last && first && position(mark) - position(first) < 3) last.push(mark);
      else groups.push([mark]);
    }
    return { lane, groups, positions: lane.marks.map(position) };
  });
  const expanded = timeline
    .flatMap(({ lane, groups }) => groups.map((marks) => ({ lane, marks })))
    .find(({ marks }) => marks.length > 1 && marks.some((mark) => mark.id === expandedMark));

  return (
    <section
      aria-label="Agent activity timeline"
      className={`relative text-xs ${chat ? "@container py-2" : "overflow-auto py-1.5 pl-1 pr-3"}`}
    >
      <div className={`flex items-center h-5 ${chat ? "" : "min-w-[400px]"}`}>
        <span className={`shrink-0 pl-2 text-muted ${label}`}>{chat ? "Actor" : null}</span>
        <div className="relative flex-1 mx-3 font-mono text-[10px] text-muted">
          {(chat ? [0, 1 / 3, 0.5, 2 / 3, 1] : [0, 1 / 3, 2 / 3, 1]).map((fraction) => (
            <span
              key={fraction}
              className={`absolute top-1/2 -translate-y-1/2 whitespace-nowrap tabular-nums ${chat && fraction > 0 && fraction < 1 ? (fraction === 0.5 ? "@[420px]:hidden" : "hidden @[420px]:inline") : ""} ${fraction === 0 ? "" : fraction === 1 ? "-translate-x-full text-foreground-strong" : "-translate-x-1/2"}`}
              style={{ left: `${fraction * 100}%` }}
            >
              {fraction === 1
                ? "Now"
                : new Date(start + span * fraction).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                    hour12: false,
                  })}
            </span>
          ))}
        </div>
      </div>

      <div className="relative">
        <div
          className={`pointer-events-none absolute right-3 top-0 bottom-0 w-px bg-border ${chat ? "hidden" : ""}`}
          aria-hidden="true"
        />
        {timeline.map(({ lane, groups, positions }) => {
          const voice = VOICE_COLORS[lane.provider] ?? VOICE_COLORS["custom-acp"];
          const minPos = positions.length > 0 ? Math.min(...positions) : 0;
          const maxPos = positions.length > 0 ? Math.max(...positions) : 0;
          const approval = pendingApprovals?.[lane.id];

          const provider =
            lane.provider === "you" ? null : formatProviderDisplayName(lane.provider);
          const latestFile = chat
            ? [...lane.marks].reverse().find((mark) => mark.filePath)?.filePath
            : null;
          return (
            <div
              key={lane.id}
              className={`flex items-center ${row} ${chat ? "border-t border-border even:bg-subtle/40" : "min-w-[400px]"}`}
            >
              <div
                className={`flex items-center shrink-0 gap-2 pr-2 ${label} ${lane.nested ? "pl-4" : "pl-2"}`}
                title={[lane.title, provider, latestFile].filter(Boolean).join(" · ")}
              >
                <span className="shrink-0" style={{ color: voice.ink }}>
                  {lane.provider === "you" ? (
                    <UserIcon aria-hidden="true" className="size-3.5" />
                  ) : (
                    <ProviderIcon providerId={lane.provider} brand />
                  )}
                </span>
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground-strong">
                    {lane.shortTitle ?? lane.title}
                  </div>
                  {latestFile && (
                    <div className="truncate font-mono text-[10px] text-muted">{latestFile}</div>
                  )}
                </div>
                {!chat && provider && (
                  <span className="shrink-0 text-[11px] text-muted">{provider}</span>
                )}
              </div>
              <div className={`relative mx-3 min-w-0 flex-1 ${row}`}>
                {chat && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-0 flex border-x border-border"
                  >
                    <span className="flex-1 border-r border-border @[420px]:hidden" />
                    <span className="hidden flex-1 border-r border-border @[420px]:block" />
                    <span className="hidden flex-1 border-r border-border @[420px]:block" />
                    <span className="flex-1" />
                  </div>
                )}
                <div
                  className="pointer-events-none absolute inset-x-0 top-1/2 h-px bg-border"
                  aria-hidden="true"
                />
                {positions.length > 1 && (
                  <div
                    className="pointer-events-none absolute top-1/2 h-[2px]"
                    style={{
                      left: `${minPos}%`,
                      width: `${Math.max(0, maxPos - minPos)}%`,
                      backgroundColor: voice.tint,
                    }}
                    aria-hidden="true"
                  />
                )}
                {groups.map((group) => {
                  const mark = group[0];
                  if (!mark) return null;
                  const multiple = group.length > 1;
                  const isExpanded = group.some((item) => item.id === expandedMark);
                  const details = multiple
                    ? `${lane.title} · ${group.length} activities`
                    : markDetails(lane, mark);
                  const color =
                    mark.waitState === "waiting"
                      ? "var(--warn)"
                      : mark.waitState === "approved"
                        ? "var(--ok)"
                        : mark.kind === "wait"
                          ? "var(--muted)"
                          : voice.ink;
                  return (
                    <button
                      type="button"
                      key={mark.id}
                      aria-expanded={multiple ? isExpanded : undefined}
                      onClick={() => {
                        if (multiple) setExpandedMark(isExpanded ? null : mark.id);
                        else onMark(mark);
                      }}
                      aria-label={details}
                      title={details}
                      className={`absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded hover:z-10 hover:bg-subtle focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-accent ${chat ? "p-1.5" : "p-0.5"}`}
                      style={{
                        left: `${position(mark)}%`,
                        color,
                      }}
                    >
                      {multiple ? (
                        <span className="block min-w-3 rounded-full bg-subtle text-center font-mono text-[9px] font-semibold tabular-nums">
                          {group.length}
                        </span>
                      ) : (
                        <MarkGlyph kind={mark.kind} color={color} />
                      )}
                    </button>
                  );
                })}
                {approval && (
                  <div className="absolute right-0 top-1/2 -translate-y-1/2 flex items-center gap-1.5 rounded-full bg-warn-bg border border-[var(--warn-line)] text-warn pl-2 pr-1 py-0.5 text-[11px] whitespace-nowrap">
                    <span>{approval.label}</span>
                    <button
                      type="button"
                      onClick={approval.onAllow}
                      className="bg-primary text-primary-text rounded-full px-2 py-0.5 font-semibold text-[10.5px]"
                    >
                      Allow
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {expanded && (
        <div className="mt-2 max-h-32 overflow-auto rounded-lg border border-border p-1">
          {expanded.marks.map((mark) => (
            <button
              key={mark.id}
              type="button"
              className="block w-full truncate rounded px-2 py-1.5 text-left hover:bg-subtle focus-visible:outline-accent"
              title={markDetails(expanded.lane, mark)}
              onClick={() => onMark(mark)}
            >
              {markDetails(expanded.lane, mark)}
            </button>
          ))}
        </div>
      )}
    </section>
  );
});
