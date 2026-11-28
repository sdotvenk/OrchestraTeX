import { afterEach, describe, expect, it, vi } from "vitest";
import { formatSentTime } from "./comments-panel";

describe("formatSentTime", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("formats valid timestamps as a short relative/local string instead of raw ISO", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T15:05:00.000Z"));
    const recentIso = "2026-11-28T15:00:00.000Z";
    const formatted = formatSentTime(recentIso);
    expect(formatted.label).toBe("5m ago");
    expect(formatted.label).not.toBe(recentIso);
    expect(formatted.title).toBe(new Date(recentIso).toLocaleString());
  });

  it("falls back to the original string for invalid timestamps", () => {
    expect(formatSentTime("not-a-timestamp")).toEqual({
      label: "not-a-timestamp",
      title: "not-a-timestamp",
    });
  });
});
