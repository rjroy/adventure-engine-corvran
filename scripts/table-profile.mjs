import {
  chmodSync, constants, copyFileSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { backend, repo, StartupError } from "./table-common.mjs";

function canonical(path) {
  try {
    return realpathSync(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return join(canonical(dirname(path)), basename(path));
  }
}

function contains(root, path) {
  const fromRoot = relative(root, path);
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function privatePath(path, label, isExpectedType) {
  const info = lstatSync(path);
  if (!isExpectedType(info) || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new StartupError(`${label} must be private, owned by your user, and not a symlink. No existing data was replaced.`);
  }
}

function privateDirectory(path, label) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  privatePath(path, label, (info) => info.isDirectory());
}

export function prepareProfile(fixture) {
  const home = homedir();
  const dataHome = isAbsolute(process.env.XDG_DATA_HOME ?? "")
    ? process.env.XDG_DATA_HOME
    : join(home, ".local/share");
  const appRoot = resolve(dataHome, "corvran-table");
  const defaultLegacy = join(home, ".corvran");
  const legacyHome = resolve(process.env.CORVRAN_HOME || defaultLegacy);
  const resolvedApp = canonical(appRoot);
  if (fixture) {
    const temporary = process.env.TMPDIR;
    if (!temporary || !isAbsolute(temporary) || !contains(canonical(temporary), resolvedApp)) {
      throw new StartupError("Use a private test-owned TMPDIR containing your disposable XDG data directory.");
    }
    privatePath(temporary, "The fixture TMPDIR", (info) => info.isDirectory());
  }
  for (const path of [defaultLegacy, legacyHome, join(repo, "adventures"),
    resolve(process.env.ADVENTURES_PATH || join(legacyHome, "adventures"))]) {
    const legacy = canonical(path);
    if (contains(legacy, resolvedApp) || contains(resolvedApp, legacy)) {
      throw new StartupError("The Table's XDG data directory overlaps legacy Corvran data. Use a separate XDG data directory.");
    }
  }

  mkdirSync(dataHome, { recursive: true, mode: 0o700 });
  privateDirectory(appRoot, "The Table data directory");
  const profile = join(appRoot, fixture ? "library-fixture" : "library");
  privateDirectory(profile, "The Table profile");
  privateDirectory(join(profile, "library-data"), "The library save directory");

  const config = join(profile, "library.json");
  if (!lstatSync(config, { throwIfNoEntry: false })) {
    const staging = mkdtempSync(join(profile, ".setup-"));
    try {
      const sample = join(staging, "library.json");
      copyFileSync(join(backend, "examples/library.json"), sample, constants.COPYFILE_EXCL);
      chmodSync(sample, 0o600);
      try {
        linkSync(sample, config);
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  }
  privatePath(config, "The library config", (info) => info.isFile());
  return config;
}
