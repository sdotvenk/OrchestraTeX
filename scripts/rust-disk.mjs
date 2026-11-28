import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [action, ...args] = process.argv.slice(2);
const windows = process.platform === "win32";
const tauriDir = fileURLToPath(new URL("../apps/desktop/src-tauri", import.meta.url));
const diskScript = fileURLToPath(new URL("./rust-disk.sh", import.meta.url));
const entryPoint = fileURLToPath(import.meta.url);
const targetDir = join(tauriDir, "target");
const gib = 1024 ** 3;

function run(program, commandArgs, cwd, env = process.env) {
  const result = spawnSync(program, commandArgs, { cwd, env, stdio: "inherit" });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function windowsTargetExists() {
  if (!lstatSync(tauriDir).isDirectory()) {
    throw new Error(`Expected a regular Rust target parent directory at ${tauriDir}`);
  }
  const stat = lstatSync(targetDir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) {
    throw new Error(`Expected a regular Rust target directory at ${targetDir}`);
  }
  return Boolean(stat);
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

function windowsDiskUsage() {
  const exists = windowsTargetExists();
  const { bavail, bsize } = statfsSync(exists ? targetDir : tauriDir);
  return { target: exists ? directorySize(targetDir) : 0, free: bavail * bsize };
}

function windowsClean() {
  if (!windowsTargetExists()) return;
  run("cargo", ["clean"], tauriDir, {
    ...process.env,
    CARGO_TARGET_DIR: targetDir,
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
  return { ...process.env, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || targetDir };
}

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
      console.log(`The pnpm scripts default to ${targetDir} on Windows.`);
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
