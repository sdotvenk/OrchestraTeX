import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSafeWindowsFullCleanTarget,
  orchestraArtifactSize,
  windowsCleanArgs,
} from "../../../../scripts/rust-disk.mjs";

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

it("chooses package cleanup for a shared target and counts only its artifacts", () => {
  const dir = mkdtempSync(join(tmpdir(), "orchestra-disk-test-"));
  try {
    mkdirSync(join(dir, "debug", "deps"), { recursive: true });
    writeFileSync(join(dir, "debug", "deps", "orchestratex-123.exe"), "1234");
    writeFileSync(join(dir, "debug", "deps", "other-123.exe"), "123456789");
    expect(orchestraArtifactSize(dir)).toBe(4);
    expect(windowsCleanArgs(dir, { isWindows: false })).toEqual(["clean", "-p", "orchestratex"]);
    expect(windowsCleanArgs(dir, { repoDefaultTarget: dir, isWindows: false })).toEqual(["clean"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
