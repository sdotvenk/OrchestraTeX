import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");

function luminance(hex: string) {
  const channels = [0, 2, 4].map((offset) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const [red = 0, green = 0, blue = 0] = channels;
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(a: string, b: string) {
  const first = luminance(a);
  const second = luminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe.each(["lux", "nocturne"])("%s editor palette", (theme) => {
  const block = css.split(`.theme-preview-${theme} {`)[1]?.split("}")[0] ?? "";
  const colors = new Map(
    Array.from(block.matchAll(/--([\w-]+): #([\da-f]{6});/gi), ([, name, color]) => [name, color]),
  );
  const read = (name: string) => {
    const value = colors.get(name);
    if (!value) throw new Error(`Missing ${theme} token ${name}`);
    return value;
  };

  it("keeps syntax and line numbers legible on editor and diff backgrounds", () => {
    for (const ink of [
      "text",
      "muted",
      "strong",
      "accent",
      "string",
      "delimiter",
      "keyword",
      "green",
      "violet",
    ]) {
      for (const surface of [
        "background",
        "line",
        "selection",
        "added",
        "removed",
        "added-word",
        "removed-word",
        "find",
      ]) {
        expect(
          contrast(read(`editor-${ink}`), read(`editor-${surface}`)),
          `${ink} on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps all 16 ANSI colors legible on the terminal background", () => {
    const ansi = [...colors.entries()].filter(([name]) => name?.startsWith("terminal-ansi-"));
    expect(ansi).toHaveLength(16);
    for (const [name, color] of ansi) {
      expect(contrast(color ?? "", read("editor-background")), name).toBeGreaterThanOrEqual(4.5);
    }
  });
});
