import { constants, type BigIntStats } from "node:fs";
import { mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { inflateSync } from "node:zlib";

export const maxImageBytes = 16 * 1024 * 1024;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function at(directory: FileHandle, name: string) {
  return `/proc/self/fd/${directory.fd}/${name}`;
}

export async function directory(path: string, privateOnly: boolean) {
  try {
    const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const info = await fd.stat();
      if (info.uid !== process.getuid?.() || (info.mode & (privateOnly ? 0o077 : 0o022)) !== 0) {
        throw new Error("Unsafe artwork directory");
      }
      return fd;
    } catch (error) {
      await fd.close();
      throw error;
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function inArtworkDirectory<T>(
  root: string, id: string, create: boolean, action: (fd: FileHandle) => Promise<T>,
): Promise<T | undefined> {
  const profile = await directory(root, true);
  if (!profile) throw new Error("Missing artwork profile");
  try {
    const art = await child(profile, "art");
    if (!art) return;
    try {
      const adventure = await child(art, id);
      if (!adventure) return;
      try {
        return await action(adventure);
      } finally {
        await adventure.close();
      }
    } finally {
      await art.close();
    }
  } finally {
    await profile.close();
  }

  async function child(parent: FileHandle, name: string) {
    const path = at(parent, name);
    if (create) {
      try {
        await mkdir(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const fd = await directory(path, true);
    if (create && !fd) throw new Error("Artwork directory disappeared");
    return fd;
  }
}

type OwnedFileOptions = { privateOnly?: boolean; freshAfter?: number };

function fileFingerprint(info: BigIntStats) {
  if (typeof info.mtimeNs !== "bigint" || typeof info.ctimeNs !== "bigint" || info.ctimeNs <= 0n) return;
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

export async function withOwnedFile<T>(
  path: string, limit: number, options: OwnedFileOptions,
  inspect: (fingerprint: string | undefined, read: () => Promise<Buffer>) => Promise<T>,
) {
  let fd: FileHandle;
  try {
    fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  try {
    const info = await fd.stat({ bigint: true });
    if (!info.isFile() || info.uid !== BigInt(process.getuid?.() ?? -1) || info.nlink !== 1n ||
      (info.mode & (options.privateOnly ? 0o077n : 0o022n)) !== 0n ||
      info.size < 1n || info.size > limit ||
      (options.freshAfter !== undefined && (info.mtimeMs < options.freshAfter || info.ctimeMs < options.freshAfter))) {
      throw new Error("Unsafe artwork file");
    }
    const fingerprint = fileFingerprint(info);
    return await inspect(fingerprint, async () => {
      const bytes = Buffer.alloc(Number(info.size));
      const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
      const after = await fd.stat({ bigint: true });
      if (bytesRead !== bytes.length || after.size !== info.size ||
        after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs || fileFingerprint(after) !== fingerprint) {
        throw new Error("Artwork changed during verification");
      }
      return bytes;
    });
  } finally {
    await fd.close();
  }
}

export function readOwnedFile(path: string, limit: number, options: OwnedFileOptions = {}) {
  return withOwnedFile(path, limit, options, (_fingerprint, read) => read());
}

export async function removeFile(path: string) {
  try {
    await unlink(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

export async function writeNew(path: string, bytes: Buffer | string) {
  const fd = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await fd.writeFile(bytes);
      await fd.sync();
    } finally {
      await fd.close();
    }
  } catch (error) {
    await removeFile(path);
    throw error;
  }
}

export async function writeState(fd: FileHandle, value: object) {
  const candidate = at(fd, `.state-${crypto.randomUUID()}`);
  await writeNew(candidate, JSON.stringify(value));
  try {
    await rename(candidate, at(fd, "state.json"));
  } catch (error) {
    await removeFile(candidate);
    throw error;
  }
}

const crcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let i = 0; i < 8; i++) byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  return byte;
});

function crc32(bytes: Buffer) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

// Native output is accepted only as a bounded, non-interlaced 8-bit PNG.
// Validate every chunk and reconstruct each scanline, not just the header.
export function verifyPNG(bytes: Buffer) {
  function invalid(): never { throw new Error("Invalid native PNG"); }
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) invalid();
  let width = 0, height = 0, channels = 0, color = 0;
  let ended = false, afterData = false, palette = false;
  const compressed: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    if (ended || offset + 12 > bytes.length) invalid();
    const length = bytes.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > bytes.length) invalid();
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, end - 4);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) ||
      crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) invalid();
    if (offset === 8 && type !== "IHDR") invalid();
    if (type === "IHDR") {
      if (offset !== 8 || length !== 13) invalid();
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      color = data[9];
      channels = color === 0 ? 1 : color === 2 ? 3 : color === 4 ? 2 : color === 6 ? 4 : 0;
      if (!width || !height || width > 4096 || height > 4096 || !channels ||
        data[8] !== 8 || data[10] !== 0 || data[11] !== 0 || data[12] !== 0) invalid();
    } else if (type === "IDAT") {
      if (afterData || !length || compressed.length >= 4096) invalid();
      compressed.push(data);
    } else {
      if (compressed.length) afterData = true;
      if (type === "IEND") {
        if (length !== 0 || !compressed.length) invalid();
        ended = true;
      } else if (type === "PLTE") {
        if (palette || afterData || (color !== 2 && color !== 6) || length < 3 || length > 768 || length % 3) invalid();
        palette = true;
      } else if (!/^[a-z]/.test(type) || type === "acTL" || type === "fcTL" || type === "fdAT") invalid();
    }
    offset = end;
  }
  if (!ended) invalid();
  const stride = width * channels;
  const expected = (stride + 1) * height;
  const pixels = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected });
  if (pixels.length !== expected) invalid();
  for (let row = 0; row < height; row++) {
    const offset = row * (stride + 1);
    const filter = pixels[offset];
    if (filter > 4) invalid();
    if (!filter) continue;
    for (let i = 0; i < stride; i++) {
      const pos = offset + 1 + i;
      const a = i >= channels ? pixels[pos - channels] : 0;
      const b = row ? pixels[pos - stride - 1] : 0;
      const c = row && i >= channels ? pixels[pos - stride - 1 - channels] : 0;
      pixels[pos] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >>> 1 : paeth(a, b, c);
    }
  }
}

function paeth(a: number, b: number, c: number) {
  const p = a + b - c;
  const da = Math.abs(p - a), db = Math.abs(p - b), dc = Math.abs(p - c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}
