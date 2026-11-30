import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import type { LatexDiagnostic } from "@/lib/latex/types";
import { pathsEqual } from "@/lib/path";

export interface TurnBuildIssue extends LatexDiagnostic {
  kind: "error" | "warning" | "reference" | "citation";
}

interface TurnBuildResult {
  success: boolean;
  newIssues: TurnBuildIssue[];
  fixedIssues: TurnBuildIssue[];
  bibliography: {
    key: string;
    change: "added" | "edited" | "removed";
    file: string;
    line: number;
  }[];
  beforePages: number | null;
  afterPages: number | null;
}

interface TurnBuildReady {
  projectPath: string;
  threadId: string;
  messageId: string;
}

export interface TurnBuild extends TurnBuildReady {
  at: number;
  result?: TurnBuildResult;
  error?: string;
}

export type TurnBuilds = Readonly<Record<string, TurnBuild | undefined>>;

const MAX_TURNS = 100;
const DELAY_MS = 375;

export function turnBuildLabel({ result, error }: TurnBuild) {
  if (error) return "Build check unavailable";
  if (!result) return "Checking build…";
  const count = (kind: TurnBuildIssue["kind"]) =>
    result.newIssues.filter((issue) => issue.kind === kind).length;
  const errors = count("error");
  if (errors) return errors === 1 ? "1 new error" : `${errors} new errors`;
  if (!result.success) return "Build failed";
  const references = count("reference");
  if (references) return references === 1 ? "1 broken ref" : `${references} broken refs`;
  const citations = count("citation");
  if (citations) return citations === 1 ? "1 missing citation" : `${citations} missing citations`;
  const warnings = count("warning");
  if (warnings) return warnings === 1 ? "1 new warning" : `${warnings} new warnings`;
  return "Build OK";
}

export function useTurnBuilds(projectPath: string | null, mainFile: string | null) {
  const [builds, setBuilds] = useState<TurnBuilds>({});
  const currentMain = useRef(mainFile);
  currentMain.current = mainFile;
  useEffect(() => {
    setBuilds({});
    if (!projectPath) return;
    let active = true;
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    const update = (build: TurnBuild) => {
      if (!active) return;
      setBuilds((previous) =>
        Object.fromEntries(
          [
            ...Object.entries(previous).filter(([id]) => id !== build.messageId),
            [build.messageId, build],
          ].slice(-MAX_TURNS),
        ),
      );
    };
    const subscription = listen<TurnBuildReady>("agent-turn-build-ready", ({ payload }) => {
      if (!active || !pathsEqual(projectPath, payload.projectPath)) return;
      const file = currentMain.current;
      const build = { ...payload, at: Date.now() };
      if (!file) {
        update({ ...build, error: "Select a main file to check the build." });
        return;
      }
      const previous = pending.get(build.messageId);
      if (previous !== undefined) clearTimeout(previous);
      update(build);
      pending.set(
        build.messageId,
        setTimeout(() => {
          pending.delete(build.messageId);
          void invoke<TurnBuildResult>("latex_verify_turn", { ...payload, mainFile: file }).then(
            (result) => update({ ...build, result }),
            (error: unknown) => update({ ...build, error: String(error) }),
          );
        }, DELAY_MS),
      );
    });
    return () => {
      active = false;
      for (const timer of pending.values()) clearTimeout(timer);
      void subscription.then((unlisten) => unlisten());
    };
  }, [projectPath]);
  return builds;
}
