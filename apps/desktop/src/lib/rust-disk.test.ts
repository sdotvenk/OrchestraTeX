import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSafeWindowsCleanTarget } from "../../../../scripts/rust-disk.mjs";

describe("isSafeWindowsCleanTarget", () => {
  const repoDefaultTarget = join("/repo", "apps", "desktop", "src-tauri", "target");
  const options = {
    repoDefaultTarget,
    localAppData: "/Users/test/AppData/Local",
    xdgCacheHome: "/Users/test/.cache",
    home: "/Users/test",
    isWindows: false,
  };

  it("allows the repo default target and OrchestraTeX-specific cache targets", () => {
    expect(isSafeWindowsCleanTarget(repoDefaultTarget, options)).toBe(true);
    expect(isSafeWindowsCleanTarget("/Users/test/AppData/Local/OrchestraTeX/target", options)).toBe(
      true,
    );
    expect(isSafeWindowsCleanTarget("/Users/test/.cache/OrchestraTeX/target", options)).toBe(true);
    expect(
      isSafeWindowsCleanTarget("/Users/test/Library/Caches/OrchestraTeX/target", options),
    ).toBe(true);
  });

  it("refuses shared or arbitrary CARGO_TARGET_DIR paths", () => {
    expect(isSafeWindowsCleanTarget("/Users/test/.cargo/shared-target", options)).toBe(false);
    expect(isSafeWindowsCleanTarget("/tmp/rust-target", options)).toBe(false);
    expect(isSafeWindowsCleanTarget("/Users/test/other-project/target", options)).toBe(false);
  });
});
