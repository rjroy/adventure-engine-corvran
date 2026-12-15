import { dlopen, read } from "bun:ffi";
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, unlinkSync, type BigIntStats,
} from "node:fs";
import { createConnection } from "node:net";
import { constants as osConstants } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { libraryWriteTimeoutMs } from "@corvran/shared";
import { LaunchError } from "./config";

const uid = process.getuid?.();

function lock(fd: number): void {
  const libc = dlopen("libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  try {
    const { flock, __errno_location } = libc.symbols;
    const address = __errno_location();
    if (address === null) throw new LaunchError("Cannot read the Table socket lock status");
    for (;;) {
      if (flock(fd, 2 | 4) === 0) return; // LOCK_EX | LOCK_NB
      const code = read.i32(address, 0);
      if (code === osConstants.errno.EINTR) continue;
      if (code === osConstants.errno.EWOULDBLOCK) throw new LaunchError("Another Table daemon owns the socket");
      throw new LaunchError(`Cannot lock the Table socket (errno ${code})`);
    }
  } finally {
    libc.close();
  }
}

function validateSeparateSocket(socketPath: string, legacySocket: string): void {
  if (resolve(socketPath) === legacySocket) throw new LaunchError("The Table socket cannot be the legacy socket");
  const canonical = join(realpathSync(dirname(socketPath)), basename(socketPath));
  const legacyCanonical = (() => {
    try {
      return realpathSync(legacySocket);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        return join(realpathSync(dirname(legacySocket)), basename(legacySocket));
      } catch (parentError) {
        if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") throw parentError;
      }
    }
  })();
  if (canonical === legacyCanonical) throw new LaunchError("The Table socket cannot be the legacy socket");
}

function sameFile(expected: BigIntStats, actual: BigIntStats | undefined): boolean {
  return actual !== undefined && expected.dev === actual.dev && expected.ino === actual.ino;
}

function isStale(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createConnection(path);
    const finish = (stale: boolean) => {
      probe.destroy();
      resolve(stale);
    };
    probe.once("connect", () => finish(false));
    probe.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    probe.setTimeout(1000, () => finish(false));
  });
}

async function removeStaleSocket(path: string): Promise<void> {
  const node = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!node) return;
  if (!node.isSocket() || node.uid !== BigInt(uid ?? -1) || node.nlink !== 1n || (node.mode & 0o077n) !== 0n) {
    throw new LaunchError("The Table socket path already contains an untrusted file");
  }
  if (!(await isStale(path)) || !sameFile(node, lstatSync(path, { bigint: true, throwIfNoEntry: false }))) {
    throw new LaunchError("The Table socket path is already in use or cannot be verified as stale");
  }
  unlinkSync(path);
  console.log("[table-daemon] Removed a stale Table socket");
}

export async function claimSocket(socketPath: string, legacySocket: string) {
  validateSeparateSocket(socketPath, legacySocket);
  const endpoint = resolve(socketPath);
  const parent = openSync(dirname(endpoint), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let lockFd: number | undefined;
  try {
    const directory = fstatSync(parent);
    if (directory.uid !== uid || (directory.mode & 0o077) !== 0) {
      throw new LaunchError("The Table socket directory must be private to the daemon user (0700)");
    }
    // Pin the directory for every check, bind and unlink so ancestor renames cannot redirect them.
    const path = `/proc/self/fd/${parent}/${basename(endpoint)}`;
    if (Buffer.byteLength(socketPath) > 107 || Buffer.byteLength(path) > 107) {
      throw new LaunchError("TABLE_SOCKET_PATH is too long for a Linux Unix socket");
    }
    const owner = openSync(`${path}.lock`,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    lockFd = owner;
    const info = fstatSync(owner);
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.nlink !== 1) {
      throw new LaunchError("The Table socket lock is not a private regular file");
    }
    lock(owner);
    await removeStaleSocket(path);
    return {
      path,
      close() {
        // Keep the lock file so all future contenders lock the same inode.
        try {
          closeSync(owner);
        } finally {
          closeSync(parent);
        }
      },
    };
  } catch (error) {
    try {
      if (lockFd !== undefined) closeSync(lockFd);
    } finally {
      closeSync(parent);
    }
    throw error;
  }
}

export function listenOnSocket(
  path: string,
  handle: (request: Request, allowLongResponse?: () => void) => Response | Promise<Response>,
) {
  // Bun can replace a pre-existing path when it binds. Never pass one to it.
  if (lstatSync(path, { throwIfNoEntry: false })) throw new LaunchError("The Table socket path is already occupied");
  const handlers = new Set<Promise<Response>>();
  const previousMask = process.umask(0o177);
  const server = (() => {
    try {
      return Bun.serve({
        unix: path,
        development: false,
        fetch(request, server) {
          const libraryPost = request.method === "POST" && new URL(request.url).pathname === "/library";
          if (libraryPost) server.timeout(request, libraryWriteTimeoutMs.ordinary.proxy / 1000);
          // Keep the upload bounded. A validated import replaces the idle timer with
          // the catalog's longer abortable deadline while it waits to send a reply.
          const allowLongResponse = libraryPost ? () => server.timeout(request, 0) : undefined;
          const response: Promise<Response> = Promise.try(() => handle(request, allowLongResponse));
          handlers.add(response);
          return response.finally(() => { handlers.delete(response); });
        },
      });
    } finally {
      process.umask(previousMask);
    }
  })();
  let node: BigIntStats | undefined;
  async function close() {
    try {
      await server.stop(true);
      // Closing a connection is not the same as waiting for an accepted command to finish.
      await Promise.allSettled(handlers);
    } finally {
      if (node && sameFile(node, lstatSync(path, { bigint: true, throwIfNoEntry: false }))) unlinkSync(path);
    }
  }
  return {
    protect() {
      node = lstatSync(path, { bigint: true });
      if (!node.isSocket() || node.uid !== BigInt(uid ?? -1)) {
        node = undefined;
        throw new LaunchError("Bun did not bind an owned Unix socket");
      }
      chmodSync(path, 0o600);
    },
    close,
  };
}
