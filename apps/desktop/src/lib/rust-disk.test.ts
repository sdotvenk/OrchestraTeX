import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSafeWindowsFullCleanTarget } from "../../../../scripts/rust-disk.mjs";

describe("isSafeWindowsFullCleanTarget", () => {
  const repoDefaultTarget = join("/repo", "apps", "desktop", "src-tauri", "target");
  const options = {
    repoDefaultTarget,
    localAppData: "/Users/test/AppData/Local",
    xdgCacheHome: "/Users/test/.cache",
    home: "/Users/test",
    isWindows: false,
  };

  it("allows the repo default target and OrchestraTeX-specific cache targets", () => {
    expect(isSafeWindowsFullCleanTarget(repoDefaultTarget, options)).toBe(true);
    expect(
      isSafeWindowsFullCleanTarget("/Users/test/AppData/Local/OrchestraTeX/target", options),
    ).toBe(true);
    expect(isSafeWindowsFullCleanTarget("/Users/test/.cache/OrchestraTeX/target", options)).toBe(
      true,
    );
    expect(
      isSafeWindowsFullCleanTarget("/Users/test/Library/Caches/OrchestraTeX/target", options),
    ).toBe(true);
  });

  it("reserves full cleanup for app-specific CARGO_TARGET_DIR paths", () => {
    expect(isSafeWindowsFullCleanTarget("/Users/test/.cargo/shared-target", options)).toBe(false);
    expect(isSafeWindowsFullCleanTarget("/tmp/rust-target", options)).toBe(false);
    expect(isSafeWindowsFullCleanTarget("/Users/test/other-project/target", options)).toBe(false);
  });
});
