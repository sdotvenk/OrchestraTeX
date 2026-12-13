/* global console */
// Build the live preview helper (engine/) and stage it as a Tauri sidecar.
//
//   node scripts/build-live-engine.mjs [--target <triple>]
//
// The binary lands in apps/desktop/src-tauri/binaries/orchestratex-tex-<triple>,
// where `tauri build --config src-tauri/tauri.live-engine.conf.json` bundles it.
// Building needs clang plus the HarfBuzz, ICU, FreeType, Fontconfig, graphite2 and
// libpng development packages that Tectonic's engine links against.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const args = process.argv.slice(2);
const targetIndex = args.indexOf("--target");
const target =
  targetIndex >= 0
    ? args[targetIndex + 1]
    : execFileSync("rustc", ["-vV"], { encoding: "utf8" })
        .split("\n")
        .find((line) => line.startsWith("host:"))
        ?.slice(5)
        .trim();
if (!target) {
  console.error("[live-engine] Could not determine the target triple");
  process.exit(1);
}

const cargoArgs = ["build", "--release", "-p", "orchestratex-tex", "--target", target];
console.log(`[live-engine] cargo ${cargoArgs.join(" ")}`);
execFileSync("cargo", cargoArgs, {
  cwd: path.join(repoRoot, "engine"),
  stdio: "inherit",
  // Ship a stripped binary; the workspace keeps debug info for profiling.
  env: { ...process.env, CARGO_PROFILE_RELEASE_DEBUG: "0", CARGO_PROFILE_RELEASE_STRIP: "true" },
});

const exe = target.includes("windows") ? ".exe" : "";
const built = path.join(repoRoot, "engine", "target", target, "release", `orchestratex-tex${exe}`);
const binaries = path.join(repoRoot, "apps", "desktop", "src-tauri", "binaries");
fs.mkdirSync(binaries, { recursive: true });
const staged = path.join(binaries, `orchestratex-tex-${target}${exe}`);
fs.copyFileSync(built, staged);
console.log(`[live-engine] Staged ${path.relative(repoRoot, staged)}`);
