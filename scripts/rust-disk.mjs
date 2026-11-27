import { spawnSync } from "node:child_process";
import { statfsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [action, ...args] = process.argv.slice(2);
const windows = process.platform === "win32";
const tauriDir = fileURLToPath(new URL("../apps/desktop/src-tauri/", import.meta.url));
const diskScript = fileURLToPath(new URL("./rust-disk.sh", import.meta.url));
const entryPoint = fileURLToPath(import.meta.url);

function run(program, commandArgs, cwd) {
  const result = spawnSync(program, commandArgs, { cwd, stdio: "inherit" });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

if (action === "verify" && !windows) {
  run("bash", [diskScript, "run", process.execPath, entryPoint, "verify-cargo"], tauriDir);
} else if (action === "verify" || action === "verify-cargo") {
  run("cargo", ["check", "--all-targets"], tauriDir);
  run("cargo", ["test"], tauriDir);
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
      if (pnpm.toLowerCase().endsWith(".exe")) run(pnpm, pnpmArgs);
      else run(process.execPath, [pnpm, ...pnpmArgs]);
      break;
    }
    case "clean":
    case "stale":
      run("cargo", ["clean"], tauriDir);
      break;
    case "report": {
      const { bavail, bsize } = statfsSync(tauriDir);
      console.log(`Free space: ${((bavail * bsize) / 1024 ** 3).toFixed(2)} GiB`);
      break;
    }
    case "setup":
      console.log("Cargo uses its configured target directory on Windows.");
      break;
    case "guard":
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
