import { spawnSync } from "node:child_process";
import { accessSync, existsSync, lstatSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export const repo = fileURLToPath(new URL("..", import.meta.url));
export const backend = join(repo, "packages/backend");
export const web = join(repo, "packages/web");

export class StartupError extends Error {}

export function run(label, action) {
  return Promise.resolve().then(action).catch((error) => {
    const message = error instanceof StartupError
      ? error.message
      : "Unexpected startup error. Check the checkout and that your user can write to its XDG data directory and /tmp.";
    console.error(`[${label}] ${message}`);
    process.exitCode = 1;
  });
}

export function selectedEnv(...names) {
  return Object.fromEntries(names
    .filter((name) => process.env[name] !== undefined)
    .map((name) => [name, process.env[name]]));
}

export const localEnv = selectedEnv(
  "PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
);

export function checkPrerequisites({ checkPolicy = true } = {}) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 20 || (major === 20 && minor < 9)) {
    throw new StartupError("Install Node.js 20.9 or later and put it on PATH.");
  }
  if (process.platform !== "linux" || !process.report.getReport().header.glibcVersionRuntime) {
    throw new StartupError("Use a Linux host with glibc for the Table.");
  }
  try {
    accessSync("/proc/self/fd");
  } catch {
    throw new StartupError("Use a Linux host with /proc mounted and accessible.");
  }
  if (checkPolicy) {
    try {
      if (lstatSync("/etc/opencode", { throwIfNoEntry: false })) {
        throw new StartupError("The embedded OpenCode 2.5.1 worker cannot isolate /etc/opencode. Use a host without that machine-wide policy; Setup does not change it.");
      }
    } catch (error) {
      if (error instanceof StartupError) throw error;
      throw new StartupError("Cannot check /etc/opencode. Use a host where the OpenCode 2.5.1 policy check is permitted.");
    }
  }
  if (spawnSync("bun", ["--version"], { env: localEnv, stdio: "ignore", timeout: 5_000 }).status !== 0) {
    throw new StartupError("Install Bun and make sure the executable on PATH works for your current user.");
  }
}

export function checkDotenv({ building = false } = {}) {
  // Next loads production dotenv files even when launched with a clean environment.
  // The root build also invokes nested Bun commands, which can load their own dotenv files.
  const directories = building ? [repo, backend, web] : [web];
  const profiles = building ? ["development", "production", "test"] : ["production"];
  const names = [".env", ".env.local", ...profiles.flatMap((profile) => [`.env.${profile}`, `.env.${profile}.local`])];
  for (const dir of directories) {
    for (const name of names) {
      if (existsSync(join(dir, name))) {
        const location = dir === web ? "packages/web" : dir === backend ? "packages/backend" : "the repository root";
        throw new StartupError(`Found ${name} in ${location}. Use a checkout without dotenv files for the Table.`);
      }
    }
  }
}
