import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, opendir, readdir, type FileHandle } from "node:fs/promises";
import type { LibraryLegacy } from "@corvran/shared";
import { z } from "zod";

const directory = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;
const maxDocument = 512 * 1024;
const maxCollectionBytes = 4 * 1024 * 1024;
const maxCollectionFiles = 1024;
export class LegacyTooLarge extends Error {}

function missing(error: unknown): undefined {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
  throw error;
}

// Anchor both document lookups to the same real directory. Never accept a filename
// from a request, follow a link, or open a FIFO in blocking mode.
function document(folder: FileHandle, name: string, read: boolean): Promise<string>;
function document(folder: FileHandle, name: string, read: boolean, optional: true): Promise<string | undefined>;
async function document(folder: FileHandle, name: string, read: boolean, optional = false) {
  const file = await open(`/proc/self/fd/${folder.fd}/${name}`,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (!optional) throw error;
    return missing(error);
  });
  if (!file) return;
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
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!text.trim()) throw new Error("Empty legacy document");
    return text;
  } finally {
    await file.close();
  }
}

// Legacy indexes name immediate <type>/<name>.md documents. Resolve only
// explicit local paths, never directories, URL tails or links inside a reference.
const reference = /(?:^|[\s(`])(?:\.\/)?([a-zA-Z0-9][a-zA-Z0-9_-]{0,119})\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,119}\.md)(?=$|[\s)`]|[.,;:!?](?:\s|$))/g;

function* references(index: string, audience: "human" | "gm") {
  const included = new Set<string>();
  for (const [, type, name] of index.matchAll(reference)) {
    // World indexes define their own reference types. Only the character
    // bootstrap can contribute a full sheet to the player's view.
    if (audience === "human" && type !== "characters") continue;
    const path = `${type}/${name}`;
    if (included.has(path)) continue;
    if (audience === "human" && included.size) throw new Error("Ambiguous player sheet");
    included.add(path);
    yield { type, name, path };
  }
}

async function referencedDocument(folder: FileHandle, type: string, name: string) {
  const parent = await open(`/proc/self/fd/${folder.fd}/${type}`, directory);
  try {
    return await document(parent, name, true);
  } finally {
    await parent.close();
  }
}

async function* stories(sources: readonly string[], onUnreadableRoot?: () => void) {
  for (const source of new Set(sources)) {
    let root: FileHandle;
    try {
      root = await open(source, directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (onUnreadableRoot) onUnreadableRoot();
        else console.warn("[table-daemon] Skipped a legacy source");
      }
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
      const character = /^\uFEFF?#[ \t]+([^\r\n]{1,120})(?:\r?\n|$)/.exec(sheet)?.[1]?.trim() ?? "";
      entries.push({ id, title, character, system: bundled && name === "lost-mines" ? "d20" : null });
    } catch {
      // Unreadable, incomplete and unsafe stories aren't library candidates.
    }
  }
  return entries;
}

const original = z.strictObject({ path: z.string().min(1), text: z.string().min(1) });
export const legacyCollection = z.strictObject({
  sources: z.array(original.extend({
    kind: z.enum(["character-index", "character-sheet", "world-index", "world-reference", "history", "archive"]),
  })).max(maxCollectionFiles),
  journals: z.array(original.extend({ owner: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/) })).max(1),
}).refine(({ journals, sources }) => journals.every(({ owner, path }) =>
  path === `characters/${owner}/journal.md` && sources.some((source) =>
    source.kind === "character-sheet" && source.path === `characters/${owner}.md`)));
export type LegacySourceCollection = z.infer<typeof legacyCollection>;
export type LegacySource = LegacySourceCollection["sources"][number];
type LegacyJournal = LegacySourceCollection["journals"][number];

export const sourceAuthority: Record<LegacySource["kind"], number> = {
  archive: 0, history: 1, "world-reference": 2, "character-index": 3, "character-sheet": 4, "world-index": 5,
};

// Expand only current records, in the original index order, without a second
// filesystem pass. An explicit archive link is still historical evidence.
export function currentRecords(sources: readonly LegacySource[]) {
  const documents = new Map(sources.map((source) => [source.path, source]));
  function expand(path: string, audience: "human" | "gm") {
    const index = documents.get(path);
    if (!index) throw new Error("Missing legacy index");
    const parts = [index.text];
    for (const ref of references(index.text, audience)) {
      const source = documents.get(ref.path);
      if (!source) throw new Error("Missing legacy reference");
      if (source.kind !== "archive") parts.push(`\n\n## ${source.path}\n\n${source.text}`);
    }
    return parts.join("");
  }
  return { sheet: expand("character.md", "human"), world: expand("world.md", "gm") };
}

const archiveName = /^(?:scene-[0-9]{3,}|[0-9]{1,13}-history)\.md$/;
const sceneArchivePrefix = "past/scene-";

function compareSources(a: LegacySource, b: LegacySource) {
  const aScene = a.kind === "archive" && a.path.startsWith(sceneArchivePrefix);
  const bScene = b.kind === "archive" && b.path.startsWith(sceneArchivePrefix);
  // Group the numbered scenes at their shared path prefix so their numeric
  // order remains consistent even alongside similarly named world references.
  if (aScene && bScene) {
    return a.path.localeCompare(b.path, undefined, { numeric: true }) || a.path.localeCompare(b.path);
  }
  return (aScene ? sceneArchivePrefix : a.path).localeCompare(bScene ? sceneArchivePrefix : b.path);
}

async function readJournal(characters: FileHandle, owner: string): Promise<LegacyJournal | undefined> {
  const character = await open(`/proc/self/fd/${characters.fd}/${owner}`, directory).catch(missing);
  if (!character) return;
  try {
    const text = await document(character, "journal.md", true, true);
    if (text !== undefined) return { owner, path: `characters/${owner}/journal.md`, text };
  } finally {
    await character.close();
  }
}

async function* archives(folder: FileHandle, collected: ReadonlySet<string>) {
  const past = await open(`/proc/self/fd/${folder.fd}/past`, directory).catch(missing);
  if (!past) return;
  try {
    const entries = await opendir(`/proc/self/fd/${past.fd}`);
    for await (const { name } of entries) {
      const path = `past/${name}`;
      if (archiveName.test(name) && !collected.has(path)) {
        // Read every recognized name through the regular-file checks, including
        // unsafe entries. Only absence of the archive directory is optional.
        yield { path, text: await document(past, name, true) };
      }
    }
  } finally {
    await past.close();
  }
}

async function collect(folder: FileHandle): Promise<LegacySourceCollection> {
  const sources: LegacySource[] = [];
  const journals: LegacyJournal[] = [];
  const collected = new Set<string>();
  let bytes = 0;
  function account(text: string) {
    bytes += Buffer.byteLength(text);
    if (bytes > maxCollectionBytes || sources.length + journals.length >= maxCollectionFiles) {
      throw new LegacyTooLarge();
    }
  }
  function add(kind: LegacySource["kind"], path: string, text: string) {
    account(text);
    sources.push({ kind, path, text });
    collected.add(path);
  }

  const character = await document(folder, "character.md", true);
  add("character-index", "character.md", character);
  for (const { name, path } of references(character, "human")) {
    const characters = await open(`/proc/self/fd/${folder.fd}/characters`, directory);
    try {
      add("character-sheet", path, await document(characters, name, true));
      // The explicit player sheet alone establishes ownership. Resolve the
      // corresponding journal relative to the same open characters directory.
      const journal = await readJournal(characters, name.slice(0, -".md".length));
      if (journal) {
        account(journal.text);
        journals.push(journal);
      }
    } finally {
      await characters.close();
    }
  }

  const world = await document(folder, "world.md", true);
  add("world-index", "world.md", world);
  for (const { type, name, path } of references(world, "gm")) {
    if (collected.has(path)) continue;
    const kind = type === "past" && archiveName.test(name) ? "archive" : "world-reference";
    add(kind, path, await referencedDocument(folder, type, name));
  }

  const history = await document(folder, "history.md", true, true);
  if (history !== undefined) add("history", "history.md", history);
  for await (const { path, text } of archives(folder, collected)) {
    add("archive", path, text);
  }
  sources.sort(compareSources);
  return { sources, journals };
}

// Server-side migration input. Never expose this collection through discovery.
export async function collectLegacySources(
  sources: readonly string[], selected: string,
  onUnavailable?: (reason: "source_not_found" | "source_unreadable") => void,
) {
  let unreadableRoot = false;
  for await (const { folder, id } of stories(sources, onUnavailable && (() => { unreadableRoot = true; }))) {
    if (id !== selected) continue;
    try {
      return await collect(folder);
    } catch (error) {
      if (error instanceof LegacyTooLarge) throw error;
      onUnavailable?.("source_unreadable");
      return;
    }
  }
  onUnavailable?.(unreadableRoot ? "source_unreadable" : "source_not_found");
}
