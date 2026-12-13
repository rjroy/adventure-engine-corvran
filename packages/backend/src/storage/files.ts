import { dlopen, read } from "bun:ffi";
import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, unlinkSync, writeFileSync, type BigIntStats,
} from "node:fs";
import { constants as osConstants } from "node:os";
import type { Document, MarkdownScope } from "./types";

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const replacement = "markdown.tmp";
const stableId = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export class FileConflict extends Error {}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function loadLibc() {
  return dlopen("libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
}

let libc: ReturnType<typeof loadLibc> | undefined;

export function lockAdventure(root: string): number | null {
  if (process.platform !== "linux") throw new Error("Table storage requires Linux");
  const { flock, __errno_location } = (libc ??= loadLibc()).symbols;
  const fd = openSync(realpathSync(root), directoryFlags);
  try {
    const errorAddress = __errno_location();
    if (errorAddress === null) throw new Error("Cannot read flock status");
    // LOCK_EX | LOCK_NB. Hold this descriptor for the store's entire lifetime.
    for (;;) {
      if (flock(fd, 2 | 4) === 0) return fd;
      const code = read.i32(errorAddress, 0);
      if (code === osConstants.errno.EINTR) continue;
      if (code === osConstants.errno.EWOULDBLOCK) break;
      throw new Error(`Cannot lock the adventure directory (errno ${code})`);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);
  return null;
}

// Anchor each lookup to an already-open directory. O_NOFOLLOW rejects symlinks
// at each new component; never resolve or concatenate caller-provided paths.
function at(fd: number, name: string): string {
  return `/proc/self/fd/${fd}/${name}`;
}

export function documentPath(document: Document): readonly string[] | null {
  switch (document.kind) {
    case "adventure": return ["adventure.md"];
    case "roster": return ["roster.md"];
    case "world": return ["world", "state.md"];
    case "gm-notes": return ["gm", "notes.md"];
    case "character-sheet":
    case "character-journal":
      return validId(document.owner)
        ? ["characters", document.owner, document.kind === "character-sheet" ? "character.md" : "journal.md"]
        : null;
    case "character-memory":
      return validId(document.owner) && validId(document.id)
        ? ["characters", document.owner, "memories", `${document.id}.md`] : null;
    case "narration":
      return validId(document.owner) && validId(document.id)
        ? ["narrator", document.owner, `${document.id}.md`] : null;
    default: return null;
  }
}

function validId(id: string): boolean {
  return typeof id === "string" && stableId.test(id);
}

export function canReadMarkdown(scope: MarkdownScope, document: Document): boolean {
  switch (scope.role) {
    case "gm":
      return document.kind === "world" || document.kind === "gm-notes" || document.kind === "character-sheet"
        || document.kind === "adventure" || document.kind === "roster";
    case "character":
      return (document.kind === "character-sheet" || document.kind === "character-journal" ||
        document.kind === "character-memory") && document.owner === scope.character;
    case "narrator":
      return document.kind === "narration" && document.owner === scope.human;
  }
}

export function canEditMarkdown(scope: MarkdownScope, document: Document): boolean {
  if (!canReadMarkdown(scope, document)) return false;
  return document.kind !== "adventure" && document.kind !== "roster" &&
    (document.kind !== "character-sheet" || scope.role === "gm");
}

function openDirectory(parent: number, name: string, create: boolean): number {
  const path = at(parent, name);
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
    }
  }
  try {
    if (create) fsyncSync(parent);
    return openSync(path, directoryFlags);
  } catch (error) {
    if (errno(error) === "ELOOP" || errno(error) === "ENOTDIR") throw new FileConflict("Unsafe Markdown directory");
    throw error;
  }
}

export function openPrivateDirectory(root: number): number {
  const fd = openDirectory(root, "table", true);
  try {
    const { mode, uid } = fstatSync(fd);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.()) {
      throw new Error("The Table journal directory must be private to the daemon OS user");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function journalPath(privateDir: number): string {
  const name = "journal.sqlite3";
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const info = lstatSync(at(privateDir, name + suffix), { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
      info.uid !== process.getuid?.())) {
      throw new Error("Unsafe Table journal file");
    }
  }
  const path = at(privateDir, name);
  // Set restrictive permissions even with a permissive daemon umask.
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  return path;
}

function inParent<T>(
  root: number, path: readonly string[], create: boolean, fn: (parent: number, name: string) => T,
): T {
  const name = path.at(-1);
  if (!name) throw new FileConflict("Missing Markdown document");
  let parent = root;
  try {
    for (const component of path.slice(0, -1)) {
      const child = openDirectory(parent, component, create);
      if (parent !== root) closeSync(parent);
      parent = child;
    }
    return fn(parent, name);
  } finally {
    if (parent !== root) closeSync(parent);
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readAt(parent: number, name: string, sync = false, staged?: BigIntStats): Buffer | null {
  let fd: number;
  try {
    fd = openSync(at(parent, name), fileFlags);
  } catch (error) {
    const code = errno(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "ENXIO" || code === "EACCES" || code === "EPERM") {
      throw new FileConflict("Unsafe or unreadable Markdown file");
    }
    throw error;
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || (staged ? !sameFile(info, staged) : info.nlink !== 1n)) {
      throw new FileConflict("Unsafe Markdown file");
    }
    const bytes = readFileSync(fd);
    if (sync) fsyncSync(fd);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function readMarkdown(root: number, path: readonly string[]): Buffer | null {
  try {
    return inParent(root, path, false, readAt);
  } catch (error) {
    if (errno(error) === "ENOENT") return null;
    throw error;
  }
}

export function hash(bytes: string | Buffer): string;
export function hash(bytes: string | Buffer | null): string | null;
export function hash(bytes: string | Buffer | null): string | null {
  return bytes === null ? null : createHash("sha256").update(bytes).digest("hex");
}

export function cleanReplacement(privateDir: number): void {
  try {
    unlinkSync(at(privateDir, replacement));
  } catch (error) {
    if (errno(error) !== "ENOENT") throw error;
  }
}

const noReplace = 1; // RENAME_NOREPLACE
const exchange = 2; // RENAME_EXCHANGE

function installRename(fromDir: number, from: string, toDir: number, to: string, flag: number): void {
  const { renameat2, __errno_location } = (libc ??= loadLibc()).symbols;
  const source = Buffer.from(`${from}\0`);
  const target = Buffer.from(`${to}\0`);
  const errorAddress = __errno_location();
  if (errorAddress === null) throw new Error("Cannot read renameat2 status");
  for (;;) {
    if (renameat2(fromDir, source, toDir, target, flag) === 0) return;
    const code = read.i32(errorAddress, 0);
    if (code === osConstants.errno.EINTR) continue;
    if (code === osConstants.errno.EEXIST || code === osConstants.errno.ENOENT) {
      throw new FileConflict("Markdown changed at installation");
    }
    // Never fall back to an unconditional rename on unsupported filesystems.
    throw new Error(`Cannot safely install Markdown (renameat2 errno ${code})`);
  }
}

function exchangeNames(path: readonly string[]) {
  const prefix = `install-${hash(path.join("/"))}`;
  return { anchor: `${prefix}.new`, swap: `${prefix}.swap` };
}

function statAt(dir: number, name: string): BigIntStats | undefined {
  return lstatSync(at(dir, name), { throwIfNoEntry: false, bigint: true });
}

function matches(dir: number, name: string, expected: string, staged?: BigIntStats): boolean {
  try {
    return hash(readAt(dir, name, false, staged)) === expected;
  } catch (error) {
    if (error instanceof FileConflict) return false;
    throw error;
  }
}

function clearExchange(privateDir: number, names: ReturnType<typeof exchangeNames>, hasSwap: boolean): void {
  if (hasSwap) {
    unlinkSync(at(privateDir, names.swap));
    fsyncSync(privateDir);
  }
  unlinkSync(at(privateDir, names.anchor));
  fsyncSync(privateDir);
}

/** Identify the daemon inode even across death mid-exchange or mid-rollback. */
function settleExchange(
  privateDir: number, names: ReturnType<typeof exchangeNames>, parent: number, name: string,
  before: string, after: string,
): void {
  const staged = statAt(privateDir, names.anchor);
  const displaced = statAt(privateDir, names.swap);
  if (!staged) {
    if (displaced) throw new FileConflict("An unverified Markdown backup needs owner reconciliation");
    return;
  }
  if (!displaced) {
    clearExchange(privateDir, names, false);
    return;
  }
  if (sameFile(displaced, staged)) {
    if (!matches(privateDir, names.swap, after, staged)) throw new FileConflict("Markdown backup was modified");
    fsyncSync(parent);
    clearExchange(privateDir, names, true);
    return;
  }
  fsyncSync(parent);
  fsyncSync(privateDir);
  if (!matches(parent, name, after, staged)) {
    throw new FileConflict("Markdown changed after exchange; displaced file retained");
  }
  if (!matches(privateDir, names.swap, before)) {
    // Restore the displaced file. A second concurrent owner change may itself
    // be displaced by this exchange; keep it rather than deleting that inode.
    installRename(privateDir, names.swap, parent, name, exchange);
    fsyncSync(parent);
    fsyncSync(privateDir);
    if (matches(privateDir, names.swap, after, staged)) clearExchange(privateDir, names, true);
    throw new FileConflict("Markdown changed before exchange");
  }
  clearExchange(privateDir, names, true);
}

export function recoverMarkdownInstall(
  root: number, privateDir: number, path: readonly string[], before: string | null, after: string,
): void {
  if (before === null) return; // NOREPLACE never captures a file.
  const names = exchangeNames(path);
  if (!statAt(privateDir, names.anchor) && !statAt(privateDir, names.swap)) return;
  try {
    inParent(root, path, false, (parent, name) => settleExchange(privateDir, names, parent, name, before, after));
  } catch (error) {
    if (errno(error) === "ENOENT") throw new FileConflict("Markdown directory disappeared; backup retained");
    throw error;
  }
}

function writeReplacement(privateDir: number, name: string, text: string): void {
  const fd = openSync(at(privateDir, name), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, text, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function applyMarkdown(
  root: number, privateDir: number, path: readonly string[], before: string | null, after: string, text: string,
  beforeInstall?: () => void,
): void {
  // Avoid creating missing directories when a nonmissing before-state was expected.
  if (before !== null && readMarkdown(root, path) === null) throw new FileConflict("Markdown disappeared");
  inParent(root, path, before === null, (parent, name) => {
    const current = hash(readAt(parent, name, true));
    if (current === after) {
      fsyncSync(parent);
      return;
    }
    if (current !== before) throw new FileConflict("Markdown changed");
    if (before === null) {
      writeReplacement(privateDir, replacement, text);
      try {
        if (hash(readAt(parent, name)) !== before) throw new FileConflict("Markdown changed");
        beforeInstall?.();
        installRename(privateDir, replacement, parent, name, noReplace);
        fsyncSync(parent);
        fsyncSync(privateDir);
      } finally {
        cleanReplacement(privateDir);
      }
    } else {
      const names = exchangeNames(path);
      writeReplacement(privateDir, names.anchor, text);
      linkSync(at(privateDir, names.anchor), at(privateDir, names.swap));
      fsyncSync(privateDir);
      if (hash(readAt(parent, name)) !== before) throw new FileConflict("Markdown changed");
      beforeInstall?.();
      installRename(privateDir, names.swap, parent, name, exchange);
      settleExchange(privateDir, names, parent, name, before, after);
    }
  });
}
