import { describe, expect, it } from "vitest";
import {
  emptyTexpressoPreview,
  mapTexpressoPoint,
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
        page: {
          generation: 1,
          frameId: "old",
          page: 0,
          revision: 1,
          bounds: [0, 0, 612, 792],
          dataUrl: "old",
        },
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
      page: {
        generation: 3,
        frameId: "image",
        page: 0,
        revision: 1,
        bounds: [0, 0, 612, 792],
        dataUrl: "image",
      },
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

describe("TeXpresso page coordinates", () => {
  it("maps a resized image with a nonzero page origin in both directions", () => {
    const image = [30, 110, 336, 506] as const;
    const page = [-10, 20, 602, 812] as const;
    expect(mapTexpressoPoint(183, 209, image, page)).toEqual({ x: 296, y: 218 });
    expect(mapTexpressoPoint(296, 218, page, image)).toEqual({ x: 183, y: 209 });
  });

  it("rejects clicks outside the image and unusable bounds", () => {
    const bounds = [0, 0, 100, 100] as const;
    expect(mapTexpressoPoint(101, 50, bounds, bounds)).toBeNull();
    expect(mapTexpressoPoint(Number.NaN, 50, bounds, bounds)).toBeNull();
    expect(mapTexpressoPoint(0, 0, [0, 0, 0, 0], bounds)).toBeNull();
    expect(mapTexpressoPoint(0, 0, bounds, [10, 0, 0, 100])).toBeNull();
  });
});
