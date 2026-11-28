import { describe, expect, it } from "vitest";
import {
  emptyTexpressoPreview,
  texpressoImageMode,
  updateTexpressoPreview,
} from "./texpresso-preview";

describe("TeXpresso preview", () => {
  it("rejects older pages and state after a newer request", () => {
    const current = updateTexpressoPreview(emptyTexpressoPreview, {
      type: "request",
      generation: 2,
    });
    expect(
      updateTexpressoPreview(current, {
        type: "page",
        page: { generation: 1, page: 0, dataUrl: "old" },
      }),
    ).toBe(current);
    expect(
      updateTexpressoPreview(current, {
        type: "state",
        state: { generation: 1, status: "alive", stale: false, reason: null },
      }),
    ).toBe(current);
  });
  it("shows images only for a current, alive and enabled session", () => {
    const page = updateTexpressoPreview(emptyTexpressoPreview, {
      type: "page",
      page: { generation: 3, page: 0, dataUrl: "image" },
    });
    expect(texpressoImageMode(true, true, page)).toBe(false);
    const alive = updateTexpressoPreview(page, {
      type: "state",
      state: { generation: 3, status: "alive", stale: false, reason: null },
    });
    expect(texpressoImageMode(true, true, alive)).toBe(true);
    expect(texpressoImageMode(false, true, alive)).toBe(false);
    expect(texpressoImageMode(true, false, alive)).toBe(false);
    const fallback = updateTexpressoPreview(alive, {
      type: "state",
      state: { generation: 3, status: "fallback", stale: true, reason: null },
    });
    expect(texpressoImageMode(true, true, fallback)).toBe(false);
  });
});
