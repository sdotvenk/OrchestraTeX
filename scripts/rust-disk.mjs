import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [action, ...args] = process.argv.slice(2);
const windows = process.platform === "win32";
const tauriDir = fileURLToPath(new URL("../apps/desktop/src-tauri", import.meta.url));
const diskScript = fileURLToPath(new URL("./rust-disk.sh", import.meta.url));
const entryPoint = fileURLToPath(import.meta.url);
const defaultTargetDir = join(tauriDir, "target");
const targetDir = resolve(process.env.CARGO_TARGET_DIR || defaultTargetDir);
const gib = 1024 ** 3;

function normalizeComparePath(path, isWindows = windows) {
  const resolved = resolve(path);
  return isWindows ? resolved.toLowerCase() : resolved;
}

export function allowedWindowsCleanTargets({
  repoDefaultTarget = defaultTargetDir,
  localAppData = process.env.LOCALAPPDATA,
  xdgCacheHome = process.env.XDG_CACHE_HOME,
  home = homedir(),
  isWindows = windows,
} = {}) {
  const candidates = [repoDefaultTarget];
  if (localAppData) {
    candidates.push(join(localAppData, "OrchestraTeX", "target"));
  }
  if (xdgCacheHome) {
    candidates.push(join(xdgCacheHome, "OrchestraTeX", "target"));
  }
  if (home) {
    candidates.push(join(home, "AppData", "Local", "OrchestraTeX", "target"));
    candidates.push(join(home, ".cache", "OrchestraTeX", "target"));
    candidates.push(join(home, "Library", "Caches", "OrchestraTeX", "target"));
  }
  return new Set(candidates.map((candidate) => normalizeComparePath(candidate, isWindows)));
}

export function isSafeWindowsFullCleanTarget(candidateDir, options = {}) {
  const isWindows = options.isWindows ?? windows;
  const allowed = allowedWindowsCleanTargets(options);
  return allowed.has(normalizeComparePath(candidateDir, isWindows));
}

function run(program, commandArgs, cwd, env = process.env) {
  const result = spawnSync(program, commandArgs, { cwd, env, stdio: "inherit" });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function windowsTargetLocation() {
  let existing;
  let path = targetDir;
  for (;;) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isDirectory()) throw new Error(`Expected a regular directory at ${path}`);
      existing ??= path;
    }
    const parent = dirname(path);
    if (parent === path) break;
    path = parent;
  }
  if (!existing) throw new Error(`Could not locate the volume for ${targetDir}`);
  return existing;
}

function directorySize(path) {
  let bytes = 0;
  for (const entry of readdirSync(path)) {
    const child = join(path, entry);
    const stat = lstatSync(child, { throwIfNoEntry: false });
    if (stat?.isDirectory()) bytes += directorySize(child);
    else if (stat?.isFile()) bytes += stat.size;
  }
  return bytes;
}

// Shared targets also contain artifacts belonging to other projects.
export function orchestraArtifactSize(target) {
  const visit = (path, owned = false) => {
    let bytes = 0;
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      const belongs = owned || /^(?:lib)?orchestratex(?:[-_.]|$)/i.test(entry.name);
      if (entry.isDirectory()) bytes += visit(child, belongs);
      else if (belongs && entry.isFile()) bytes += lstatSync(child).size;
    }
    return bytes;
  };
  return visit(target);
}

export function windowsCleanArgs(target, options = {}) {
  return isSafeWindowsFullCleanTarget(target, options)
    ? ["clean"]
    : ["clean", "-p", "orchestratex"];
}

function windowsDiskUsage() {
  const location = windowsTargetLocation();
  const { bavail, bsize } = statfsSync(location);
  return {
    target:
      location === targetDir
        ? isSafeWindowsFullCleanTarget(targetDir)
          ? directorySize(targetDir)
          : orchestraArtifactSize(targetDir)
        : 0,
    free: bavail * bsize,
  };
}

function windowsClean() {
  if (windowsTargetLocation() !== targetDir) return;
  const fullClean = isSafeWindowsFullCleanTarget(targetDir);
  if (!fullClean) {
    console.log(`Cleaning OrchestraTeX artifacts in CARGO_TARGET_DIR (${targetDir}).`);
  }
  const args = windowsCleanArgs(targetDir);
  run("cargo", args, tauriDir, {
    ...windowsBuildEnv(),
    CARGO_BUILD_BUILD_DIR: targetDir,
    CARGO_CACHE_AUTO_CLEAN_FREQUENCY: "never",
  });
}

function budgetGiB(name, fallback) {
  const value = process.env[name] || fallback;
  if (!/^\d{1,9}$/.test(value)) {
    throw new Error("Disk thresholds must be nonnegative whole GiB values.");
  }
  return Number(value) * gib;
}

function windowsGuard() {
  const maxTarget = budgetGiB("ORCHESTRATEX_TARGET_MAX_GIB", "6");
  const minFree = budgetGiB("ORCHESTRATEX_FREE_MIN_GIB", "8");
  const { target, free } = windowsDiskUsage();
  if (target <= maxTarget && free >= minFree) return;
  console.log(
    `Rust disk budget exceeded (${(target / gib).toFixed(2)} GiB in target, ${(free / gib).toFixed(2)} GiB free).`,
  );
  windowsClean();
}

function windowsBuildEnv() {
  return { ...process.env, CARGO_TARGET_DIR: targetDir };
}

function isInvokedAsCli() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(entryPoint);
  } catch {
    return resolve(process.argv[1]) === resolve(entryPoint);
  }
}

if (isInvokedAsCli()) {
  if (action === "verify" && !windows) {
    run("bash", [diskScript, "run", process.execPath, entryPoint, "verify-cargo"], tauriDir);
  } else if (action === "verify" || action === "verify-cargo") {
    if (windows) windowsGuard();
    const env = windows ? windowsBuildEnv() : process.env;
    run("cargo", ["check", "--all-targets"], tauriDir, env);
    run("cargo", ["test"], tauriDir, env);
  } else if (!windows) {
    run("bash", [diskScript, action, ...args]);
  } else {
    switch (action) {
      case "run":
      case "bundle": {
        // pnpm exposes its entry point to lifecycle scripts. Launch it directly
        // so Windows doesn't need bash or shell interpolation of arguments.
        const pnpm = process.env.npm_execpath;
        if (args[0] !== "pnpm" || !pnpm) {
          console.error("Run the Tauri scripts through pnpm.");
          process.exitCode = 1;
          break;
        }
        const pnpmArgs = args.slice(1);
        windowsGuard();
        const env = windowsBuildEnv();
        if (pnpm.toLowerCase().endsWith(".exe")) run(pnpm, pnpmArgs, undefined, env);
        else run(process.execPath, [pnpm, ...pnpmArgs], undefined, env);
        break;
      }
      case "clean":
      case "stale":
        windowsClean();
        break;
      case "report": {
        const { target, free } = windowsDiskUsage();
        console.log(`Rust target: ${(target / gib).toFixed(2)} GiB`);
        console.log(`Free space: ${(free / gib).toFixed(2)} GiB`);
        break;
      }
      case "setup":
        console.log(`The pnpm scripts default to ${defaultTargetDir} on Windows.`);
        break;
      case "guard":
        windowsGuard();
        break;
      case "release":
        break;
      case "watch-install":
      case "watch-uninstall":
        console.error("The disk watchdog requires macOS.");
        process.exitCode = 1;
        break;
      default:
        console.error(`Unknown action for ${entryPoint}`);
        process.exitCode = 1;
    }
  }
}
