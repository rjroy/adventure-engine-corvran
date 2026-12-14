import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, type FileHandle } from "node:fs/promises";
import type { LibraryLegacy } from "@corvran/shared";

const directory = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;
const maxDocument = 512 * 1024;
export class LegacyTooLarge extends Error {}

// Anchor both document lookups to the same real directory. Never accept a filename
// from a request, follow a link, or open a FIFO in blocking mode.
async function document(folder: FileHandle, name: string, read: boolean) {
  const file = await open(`/proc/self/fd/${folder.fd}/${name}`,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || !info.size) throw new Error("Unsafe legacy document");
    if (info.size > maxDocument) throw new LegacyTooLarge();
    if (!read) return "";
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await file.stat();
    if (bytesRead !== bytes.length || after.size !== info.size || after.ctimeMs !== info.ctimeMs) {
      throw new Error("Legacy document changed while reading");
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.trim()) throw new Error("Empty legacy document");
    return text;
  } finally {
    await file.close();
  }
}

// Legacy indexes name immediate <type>/<name>.md documents. Resolve only
// explicit local paths, never directories, URL tails or links inside a reference.
const reference = /(?:^|[\s(`])(?:\.\/)?([a-zA-Z0-9][a-zA-Z0-9_-]{0,119})\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,119}\.md)(?=$|[\s)`]|[.,;:!?](?:\s|$))/g;

async function expand(folder: FileHandle, index: string, audience: "human" | "gm") {
  const included = new Set<string>();
  const parts = [index];
  let size = Buffer.byteLength(index);
  for (const [, type, name] of index.matchAll(reference)) {
    // World indexes define their own reference types. Only the character
    // bootstrap can contribute a full sheet to the player's view.
    if (audience === "human" && type !== "characters") continue;
    const path = `${type}/${name}`;
    if (included.has(path)) continue;
    if (audience === "human" && included.size) throw new Error("Ambiguous player sheet");
    included.add(path);
    const parent = await open(`/proc/self/fd/${folder.fd}/${type}`, directory);
    try {
      const content = await document(parent, name, true);
      const section = `\n\n## ${path}\n\n${content}`;
      size += Buffer.byteLength(section);
      if (size > maxDocument) throw new LegacyTooLarge();
      parts.push(section);
    } finally {
      await parent.close();
    }
  }
  return parts.join("");
}

async function* stories(sources: readonly string[]) {
  for (const source of new Set(sources)) {
    let root: FileHandle;
    try {
      root = await open(source, directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[table-daemon] Skipped a legacy source");
      continue;
    }
    try {
      const children = await readdir(`/proc/self/fd/${root.fd}`, { withFileTypes: true });
      for (const { name } of children.filter((child) => child.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!/^[a-z0-9_][a-z0-9_-]{0,119}$/.test(name) || !/[a-z0-9]/.test(name)) continue;
        const folder = await open(`/proc/self/fd/${root.fd}/${name}`, directory).catch(() => undefined);
        if (!folder) continue;
        try {
          // Never assign by scan order. Bind the opaque handle to the exact
          // opened directory, even if a replacement now occupies its old slug.
          const stat = await folder.stat({ bigint: true });
          const identity = [source, name, stat.dev, stat.ino, stat.birthtimeNs].join("\0");
          const id = `legacy-${createHash("sha256").update(identity).digest("hex")}`;
          yield { folder, name, id, bundled: source === sources[0] };
        } finally {
          await folder.close();
        }
      }
    } finally {
      await root.close();
    }
  }
}

export async function discoverLegacy(sources: readonly string[]) {
  const entries: LibraryLegacy[] = [];
  for await (const { folder, name, id, bundled } of stories(sources)) {
    try {
      // No world text (not even a possible spoiler in a heading) enters discovery.
      await document(folder, "world.md", false);
      const sheet = await document(folder, "character.md", true);
      const title = name.replace(/[-_]/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase()).trim();
      const character = /^#[ \t]+([^\r\n]{1,120})(?:\r?\n|$)/.exec(sheet)?.[1]?.trim() ?? "";
      entries.push({ id, title, character, system: bundled && name === "lost-mines" ? "d20" : null });
    } catch {
      // Unreadable, incomplete and unsafe stories aren't library candidates.
    }
  }
  return entries;
}

export async function importLegacy(sources: readonly string[], selected: string) {
  for await (const { folder, id } of stories(sources)) {
    if (id !== selected) continue;
    try {
      const sheet = await expand(folder, await document(folder, "character.md", true), "human");
      const world = await expand(folder, await document(folder, "world.md", true), "gm");
      return { sheet, world };
    } catch (error) {
      if (error instanceof LegacyTooLarge) throw error;
      return;
    }
  }
}
