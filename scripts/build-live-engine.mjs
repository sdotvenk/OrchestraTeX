/* global console */
// Build the live preview helper (engine/) and stage it as a Tauri sidecar.
//
//   node scripts/build-live-engine.mjs [--target <triple>]
//
// The binary lands in apps/desktop/src-tauri/binaries/orchestratex-tex-<triple>,
// and the script writes binaries/live-engine.conf.json for
// `tauri build --config src-tauri/binaries/live-engine.conf.json` to bundle it.
// Building needs clang plus the ICU, FreeType, Fontconfig, graphite2 and libpng
// development packages that Tectonic's engine links against.
//
// On macOS those libraries come from Homebrew, which other Macs don't have, so
// the script copies them into binaries/frameworks, points the helper and each
// library at them through @rpath, and has Tauri copy them into Contents/Frameworks.
//
// On Linux the libraries are linked statically where a static archive exists
// (ICU, FreeType, Fontconfig, libpng and their dependencies), because ICU's
// soname changes with every distribution release. The helper then needs only
// glibc, libstdc++ and graphite2, so one build runs on any distribution the app
// does. Set ORCHESTRATEX_DYNAMIC_LIBS=1 to link everything dynamically instead.
//
// On Windows the libraries come from vcpkg's x64-windows-static-release triplet
// (or arm64-windows-static-release) and the C runtime is linked statically, so
// the helper is one self-contained .exe. It needs clang-cl (Visual Studio's
// "C++ Clang tools" component, or LLVM) and VCPKG_ROOT pointing at a vcpkg
// checkout with icu, freetype, fontconfig, graphite2 and libpng installed for
// that triplet.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// fileURLToPath, not URL.pathname, which is "/C:/..." on Windows.
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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

const apple = target.includes("apple");
const linux = target.includes("linux");
const windows = target.includes("windows");
const cargoArgs = ["build", "--release", "-p", "orchestratex-tex", "--target", target];
console.log(`[live-engine] cargo ${cargoArgs.join(" ")}`);
const env = {
  ...process.env,
  // Ship a stripped binary; the workspace keeps debug info for profiling.
  CARGO_PROFILE_RELEASE_DEBUG: "0",
  CARGO_PROFILE_RELEASE_STRIP: "true",
};
if (apple) {
  // Room to rewrite library paths after linking.
  const key = `CARGO_TARGET_${target.toUpperCase().replaceAll("-", "_")}_RUSTFLAGS`;
  env[key] = `${process.env[key] ?? ""} -C link-arg=-Wl,-headerpad_max_install_names`.trim();
}
if (windows) {
  const triplet = target.startsWith("aarch64")
    ? "arm64-windows-static-release"
    : "x64-windows-static-release";
  env.TECTONIC_DEP_BACKEND = "vcpkg";
  env.VCPKGRS_TRIPLET = process.env.VCPKGRS_TRIPLET ?? triplet;
  const key = `CARGO_TARGET_${target.toUpperCase().replaceAll("-", "_")}_RUSTFLAGS`;
  env[key] = `${process.env[key] ?? ""} -C target-feature=+crt-static`.trim();
}
if (linux && !process.env.ORCHESTRATEX_DYNAMIC_LIBS) {
  // Tectonic's own recipe for portable Linux binaries: static where an archive
  // exists, dynamic for libc and for libraries without one (graphite2).
  env.TECTONIC_PKGCONFIG_FORCE_SEMI_STATIC = "1";
  env.PKG_CONFIG_ALL_STATIC = "1";
  env.PKG_CONFIG_ALLOW_SYSTEM_LIBS = "1";
}
execFileSync("cargo", cargoArgs, { cwd: path.join(repoRoot, "engine"), stdio: "inherit", env });

const exe = target.includes("windows") ? ".exe" : "";
const built = path.join(repoRoot, "engine", "target", target, "release", `orchestratex-tex${exe}`);
const binaries = path.join(repoRoot, "apps", "desktop", "src-tauri", "binaries");
fs.mkdirSync(binaries, { recursive: true });
const staged = path.join(binaries, `orchestratex-tex-${target}${exe}`);
fs.copyFileSync(built, staged);
fs.chmodSync(staged, 0o755);
console.log(`[live-engine] Staged ${path.relative(repoRoot, staged)}`);

const frameworks = apple ? bundleDylibs(staged) : [];
if (linux) checkLinuxHelper(staged);
// The relinked or statically linked helper must start.
if (windows) execFileSync(staged, ["--version"], { stdio: "inherit" });
const config = {
  bundle: {
    externalBin: ["binaries/orchestratex-tex"],
    // Destinations are relative to Contents/, sources to src-tauri/.
    ...(frameworks.length > 0
      ? {
          macOS: {
            files: Object.fromEntries(frameworks.map((f) => [`Frameworks/${path.basename(f)}`, f])),
            // Lets the hardened-runtime helper load the ad-hoc signed libraries.
            entitlements: "live-engine.entitlements.plist",
          },
        }
      : {}),
  },
};
const configPath = path.join(binaries, "live-engine.conf.json");
fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
console.log(`[live-engine] Wrote ${path.relative(repoRoot, configPath)}`);

/** Fail the build if the Linux helper loads a library that varies between distributions. */
function checkLinuxHelper(helper) {
  if (!process.env.ORCHESTRATEX_DYNAMIC_LIBS) {
    const stable =
      /^(linux-vdso|ld-linux[\w-]*|libc|libm|libdl|libpthread|librt|libgcc_s|libstdc\+\+|libgraphite2)\.so/;
    const needed = execFileSync("ldd", [helper], { encoding: "utf8" })
      .split("\n")
      .map((line) => line.trim().split(" ")[0])
      .filter(Boolean);
    const unstable = needed.filter((lib) => !stable.test(path.basename(lib)));
    if (unstable.length > 0) {
      throw new Error(
        `The helper still loads ${unstable.join(", ")}. Install the static -dev packages, or set ORCHESTRATEX_DYNAMIC_LIBS=1.`,
      );
    }
  }
  execFileSync(helper, ["--version"], { stdio: "inherit" });
}

/** Libraries outside the OS that `file` loads, as [reference, resolved path]. */
function foreignDeps(file) {
  const lines = execFileSync("otool", ["-L", file], { encoding: "utf8" }).split("\n").slice(1);
  const deps = [];
  for (const line of lines) {
    const ref = line.trim().split(" (")[0];
    if (!ref || ref.startsWith("/usr/lib/") || ref.startsWith("/System/")) continue;
    let resolved = ref;
    if (ref.startsWith("@loader_path/")) {
      resolved = path.join(path.dirname(file), ref.slice("@loader_path/".length));
    } else if (ref.startsWith("@rpath/")) {
      // Homebrew libraries that use @rpath keep their siblings next to them.
      resolved = path.join(path.dirname(fs.realpathSync(file)), ref.slice("@rpath/".length));
    }
    if (path.basename(resolved) === path.basename(file)) continue; // the library's own id
    deps.push([ref, resolved]);
  }
  return deps;
}

/** Copy the helper's non-system dylibs beside it and relink everything via @rpath. */
function bundleDylibs(helper) {
  const dir = path.join(binaries, "frameworks");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const copied = new Map(); // basename -> original path
  const queue = [helper];
  const sources = new Map([[helper, helper]]);
  while (queue.length > 0) {
    const file = queue.shift();
    for (const [ref, resolved] of foreignDeps(sources.get(file))) {
      const base = path.basename(resolved);
      execFileSync("install_name_tool", ["-change", ref, `@rpath/${base}`, file]);
      if (copied.has(base)) continue;
      if (!fs.existsSync(resolved)) throw new Error(`${file} needs ${ref}, which was not found`);
      const dest = path.join(dir, base);
      fs.copyFileSync(fs.realpathSync(resolved), dest);
      fs.chmodSync(dest, 0o755);
      execFileSync("install_name_tool", ["-id", `@rpath/${base}`, dest]);
      copied.set(base, resolved);
      sources.set(dest, resolved);
      queue.push(dest);
    }
  }
  // Inside the app the libraries sit in Contents/Frameworks; while staged, in ./frameworks.
  for (const rpath of ["@executable_path/../Frameworks", "@executable_path/frameworks"]) {
    execFileSync("install_name_tool", ["-add_rpath", rpath, helper]);
  }
  const entitlements = path.join(
    repoRoot,
    "apps",
    "desktop",
    "src-tauri",
    "live-engine.entitlements.plist",
  );
  for (const file of [...[...copied.keys()].map((base) => path.join(dir, base)), helper]) {
    // Sign the helper as Tauri will (hardened runtime), so the --version check
    // below catches library validation failures before they ship.
    const extra = file === helper ? ["--options", "runtime", "--entitlements", entitlements] : [];
    execFileSync("codesign", ["--force", "--sign", "-", ...extra, file]);
    const left = foreignDeps(file).filter(([ref]) => !ref.startsWith("@rpath/"));
    if (left.length > 0) throw new Error(`${file} still loads ${left.map(([r]) => r).join(", ")}`);
  }
  // The relinked helper must still start.
  execFileSync(helper, ["--version"], { stdio: "inherit" });
  console.log(`[live-engine] Bundled ${copied.size} libraries: ${[...copied.keys()].join(", ")}`);
  return [...copied.keys()].map((base) => `binaries/frameworks/${base}`);
}
