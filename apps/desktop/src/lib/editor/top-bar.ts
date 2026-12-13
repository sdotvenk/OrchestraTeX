import type { WorkspaceMode } from "@/lib/agent/types";

export const TITLE_BAR_CENTER_RESERVE = 256;
export const TITLE_BAR_MAC_INSET = 78;
export const TITLE_BAR_EDGE_INSET = 14;

export function titleBarLayout(mac: boolean, drawnWindowControls = false) {
  return {
    leftInset: mac ? TITLE_BAR_MAC_INSET : TITLE_BAR_EDGE_INSET,
    // Drawn window controls sit flush with the window edge, like native ones.
    rightInset: drawnWindowControls ? 0 : TITLE_BAR_EDGE_INSET,
    gridTemplateColumns: `minmax(0, 1fr) ${TITLE_BAR_CENTER_RESERVE}px minmax(0, 1fr)`,
  };
}

export function getTopBarState({
  hasProject,
  home,
  usage,
  mode,
  view,
}: {
  hasProject: boolean;
  home: boolean;
  usage: boolean;
  mode: WorkspaceMode;
  view: "write" | "agents" | "history";
}) {
  const surface = usage ? "usage" : home || !hasProject ? "home" : mode;
  return {
    surface,
    project: surface === "ide" || surface === "chat",
    tabs: surface === "ide",
    compile: surface === "ide" && view === "write",
  };
}
