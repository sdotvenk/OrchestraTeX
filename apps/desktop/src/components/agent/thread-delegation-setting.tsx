"use client";

import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import type { ThreadSummary } from "@/lib/agent/types";

export function ThreadDelegationSetting({
  thread,
  onChange,
}: {
  thread: ThreadSummary;
  onChange: (enabled: boolean) => void;
}) {
  const id = useId();
  const isAcp = thread.providerId === "antigravity" || thread.providerId === "custom-acp";
  const unsupported = thread.agentDelegationSupported === false;
  const description = unsupported
    ? isAcp
      ? "This ACP agent does not support the HTTP tools required for delegation. You can delegate from the toolbar."
      : "Delegation tools are unavailable in this session."
    : isAcp && thread.agentDelegationSupported === undefined
      ? "Requires ACP support for HTTP tools. Support is checked when the agent starts."
      : "Allow this agent to start and manage child threads in the same checkout. You handle approvals.";

  return (
    <div className="mb-3 flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5">
      <div className="min-w-0">
        <label htmlFor={id} className="text-xs font-medium text-foreground-strong">
          Let agents delegate
        </label>
        <p id={`${id}-description`} className="mt-0.5 text-[11px] leading-snug text-muted">
          {description}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={`${id}-description`}
        type="button"
        checked={(thread.allowAgentDelegation ?? true) && !unsupported}
        disabled={unsupported}
        onCheckedChange={onChange}
      />
    </div>
  );
}
