import { describe, expect, it } from "vitest";
import { getTopBarState, TITLE_BAR_CENTER_RESERVE, titleBarLayout } from "./top-bar";

describe("top bar state", () => {
  const project = {
    hasProject: true,
    home: false,
    usage: false,
    mode: "ide",
    view: "write",
  } as const;

  it.each([
    ["IDE Write", project, { surface: "ide", project: true, tabs: true, compile: true }],
    [
      "IDE Agents",
      { ...project, view: "agents" },
      { surface: "ide", project: true, tabs: true, compile: false },
    ],
    [
      "IDE History",
      { ...project, view: "history" },
      { surface: "ide", project: true, tabs: true, compile: false },
    ],
    [
      "Chat with Write stored",
      { ...project, mode: "chat" },
      { surface: "chat", project: true, tabs: false, compile: false },
    ],
    [
      "first launch",
      { ...project, hasProject: false },
      { surface: "home", project: false, tabs: false, compile: false },
    ],
    [
      "Home over a project",
      { ...project, home: true },
      { surface: "home", project: false, tabs: false, compile: false },
    ],
    [
      "Usage from Home",
      { ...project, home: true, usage: true },
      { surface: "usage", project: false, tabs: false, compile: false },
    ],
    [
      "Usage from Chat",
      { ...project, mode: "chat", usage: true },
      { surface: "usage", project: false, tabs: false, compile: false },
    ],
  ] as const)("scopes controls to %s", (_name, state, expected) => {
    expect(getTopBarState(state)).toEqual(expected);
  });
});

describe("top bar layout", () => {
  it.each([960, 1111, 1512])("centers the notch reserve at %d px", (width) => {
    const layout = titleBarLayout(true);
    const sideWidth = (width - TITLE_BAR_CENTER_RESERVE) / 2;
    expect(layout.gridTemplateColumns).toBe("minmax(0, 1fr) 256px minmax(0, 1fr)");
    expect(width / 2 - 120 - sideWidth).toBeGreaterThanOrEqual(8);
    expect(sideWidth + TITLE_BAR_CENTER_RESERVE - (width / 2 + 120)).toBeGreaterThanOrEqual(8);
    expect(sideWidth - layout.leftInset).toBeGreaterThanOrEqual(274);
    expect(sideWidth - layout.rightInset).toBeGreaterThanOrEqual(338);
  });

  it("puts drawn Windows and Linux controls flush with the edge", () => {
    expect(titleBarLayout(false, true)).toMatchObject({ leftInset: 14, rightInset: 0 });
  });

  it("reserves native traffic lights without shifting the center track", () => {
    expect(titleBarLayout(true)).toMatchObject({ leftInset: 78, rightInset: 14 });
    expect(titleBarLayout(false)).toEqual({
      ...titleBarLayout(true),
      leftInset: 14,
    });
  });
});
