import { describe, expect, it } from "vitest";
import { GENERATED_README, shouldWriteReadme } from "./readme";

describe("generated project README", () => {
  it("allows a missing or unchanged generated README", () => {
    expect(shouldWriteReadme(null)).toBe(true);
    expect(shouldWriteReadme(GENERATED_README)).toBe(true);
  });
  it("preserves user files, including edits to generated text", () => {
    expect(shouldWriteReadme("My notes")).toBe(false);
    expect(shouldWriteReadme(`${GENERATED_README}\nMy notes`)).toBe(false);
    expect(shouldWriteReadme("")).toBe(false);
  });
});
