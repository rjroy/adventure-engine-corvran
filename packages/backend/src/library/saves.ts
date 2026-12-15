import { closeSync, constants, fstatSync, fsyncSync, lstatSync } from "node:fs";
import { mkdir, open, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { LibraryAdventureSchema, LibraryDraftSchema } from "@corvran/shared";
import { z } from "zod";
import { LaunchError, type LaunchConfig } from "../launcher/config";
import { lockAdventure } from "../storage/files";
import type { OpenTableOptions } from "../table";
import { legacyCollection } from "./legacy";

const summary = LibraryAdventureSchema.omit({ art: true });
export type Summary = z.infer<typeof summary>;
const catalog = z.object({
  version: z.literal(1),
  profileID: summary.shape.id.nullable(),
  adventures: z.array(summary),
  draft: LibraryDraftSchema.nullable(),
  chatKeys: z.array(z.string().uuid()).max(100),
}).strict().refine(({ draft, chatKeys }) =>
  (draft?.revision ?? 0) === chatKeys.length && (draft?.messages.length ?? 0) === chatKeys.length * 2
  && new Set(chatKeys).size === chatKeys.length);
export type CatalogData = z.infer<typeof catalog>;
const scenario = z.strictObject({
  sheet: z.string().min(1), world: z.string().min(1), legacy: legacyCollection.optional(),
});
export type Scenario = z.infer<typeof scenario>;
type SavedGame = LaunchConfig["game"] & Pick<OpenTableOptions, "initialHumanMemory" | "worldSources">;
const privateDirectory = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function checkPrivate(path: string, directory: boolean) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0
    || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1)) {
    throw new LaunchError("Unsafe library storage. Check ownership, permissions and links.");
  }
  return info;
}

async function readJSON(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || !info.isFile() || info.nlink !== 1) {
      throw new LaunchError("Unsafe library file");
    }
    return JSON.parse(await file.readFile("utf8")) as unknown;
  } finally {
    await file.close();
  }
}

async function writeNew(path: string, value: object) {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(value));
    await file.sync();
  } finally {
    await file.close();
  }
}

function profileSummary(config: LaunchConfig) {
  const { adventureID: id, participants, system } = config.game;
  const humans = participants.filter((participant) => participant.controller === "human");
  if (humans.length !== 1) throw new LaunchError("The library adventure needs one human character");
  const title = id.replace(/[-_]/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  return summary.parse({ id, title, character: humans[0].name, system, artStyle: "", lastPlayed: null });
}

// Admission and the eventual first open must use exactly the same roster and rules.
export function newGame(entry: Summary, { sheet, world, legacy }: Scenario,
  packageDirectories: LaunchConfig["game"]["packageDirectories"]): SavedGame {
  return {
    adventureID: entry.id, system: entry.system, world, packageDirectories,
    // Keep source positions stable once published: checkpointed reads use them.
    worldSources: legacy?.sources,
    initialHumanMemory: legacy?.journals.map(({ text }) => text),
    participants: [
      { id: "gm", name: "Game Master", role: "gm", controller: "agent" },
      { id: "player", name: entry.character, role: "character", controller: "human", sheet },
    ],
  };
}

export async function openSaves(config: LaunchConfig) {
  const { library } = config;
  if (!library) throw new LaunchError("Missing library profile");
  const lock = lockAdventure(library.root);
  if (lock === null) throw new LaunchError("Another Table daemon owns the library");
  const fd = lock;
  try {
    const profile = checkPrivate(library.root, true);
    const locked = fstatSync(fd);
    if (!profile || profile.ino !== locked.ino || profile.dev !== locked.dev) throw new LaunchError("Library changed");
    // Keep the lock on the directory, not the replaceable manifest.
    const root = `/proc/self/fd/${fd}`;
    const manifest = join(root, "catalog.json");
    const saves = join(root, "saves");
    const seed = library.hasProfileSave ? profileSummary(config) : undefined;
    let published = checkPrivate(manifest, false);
    let current = published ? catalog.parse(await readJSON(manifest))
      : catalog.parse({ version: 1, profileID: seed?.id ?? null, adventures: seed ? [seed] : [], draft: null, chatKeys: [] });
    const ids = new Set<string>();
    for (const entry of current.adventures) {
      if (ids.has(entry.id)) throw new LaunchError("Duplicate library entry");
      ids.add(entry.id);
      if (entry.id === seed?.id) {
        if (entry.character !== seed.character || entry.system !== seed.system) {
          throw new LaunchError("The library config does not match the saved adventure");
        }
      } else if (!z.string().uuid().safeParse(entry.id).success) {
        throw new LaunchError("Missing library profile adventure");
      }
    }
    if (current.profileID !== (seed?.id ?? null) || (seed && !ids.has(seed.id))) {
      throw new LaunchError("The library profile identity has changed");
    }

    // The manifest publishes a new save and consumes its draft in one rename.
    // Until then the prepared directory is unreachable by any library request.
    async function commit(next: CatalogData, signal?: AbortSignal) {
      const validated = catalog.parse(next);
      const candidate = join(root, `.catalog-${crypto.randomUUID()}`);
      try {
        await writeNew(candidate, validated);
        const prior = checkPrivate(manifest, false);
        if (prior?.ino !== published?.ino || prior?.dev !== published?.dev || prior?.ctimeMs !== published?.ctimeMs) {
          throw new LaunchError("The library manifest changed outside the daemon");
        }
        signal?.throwIfAborted();
        await rename(candidate, manifest);
      } catch (error) {
        await unlink(candidate).catch((failure: NodeJS.ErrnoException) => {
          if (failure.code !== "ENOENT") throw failure;
        });
        throw error;
      }
      current = validated;
      published = checkPrivate(manifest, false);
      fsyncSync(fd);
    }

    async function publish(id: string, contents: Scenario, next: CatalogData, signal: AbortSignal) {
      z.string().uuid().parse(id);
      signal.throwIfAborted();
      if (!checkPrivate(saves, true)) {
        await mkdir(saves, { mode: 0o700 });
        fsyncSync(fd);
      }
      const parent = await open(saves, privateDirectory);
      try {
        const path = `/proc/self/fd/${parent.fd}/${id}`;
        signal.throwIfAborted();
        await mkdir(path, { mode: 0o700 });
        let child: FileHandle | undefined;
        try {
          child = await open(path, privateDirectory);
          signal.throwIfAborted();
          await writeNew(`/proc/self/fd/${child.fd}/scenario.json`, scenario.parse(contents));
          await child.sync();
          await parent.sync();
          signal.throwIfAborted();
          await commit(next, signal);
        } catch (error) {
          // A failure syncing the manifest can happen *after* its rename.
          // Only undo a save which is definitely still unpublished.
          if (!current.adventures.some((item) => item.id === id)) {
            try {
              if (child) {
                await unlink(`/proc/self/fd/${child.fd}/scenario.json`).catch((failure: NodeJS.ErrnoException) => {
                  if (failure.code !== "ENOENT") throw failure;
                });
              }
              await rmdir(path);
              await parent.sync();
            } catch (cleanup) {
              throw new AggregateError([error, cleanup], "Failed to remove an unpublished library save");
            }
          }
          throw error;
        } finally {
          await child?.close();
        }
      } finally {
        await parent.close();
      }
    }

    async function load(entry: Summary): Promise<{ root: string; game: SavedGame }> {
      if (entry.id === seed?.id && config.root) {
        const path = join(root, basename(config.root));
        if (!checkPrivate(path, true)) throw new LaunchError("Missing library profile save");
        return { root: path, game: config.game };
      }
      const path = join(saves, z.string().uuid().parse(entry.id));
      if (!checkPrivate(saves, true) || !checkPrivate(path, true)) throw new LaunchError("Missing save");
      const contents = scenario.parse(await readJSON(join(path, "scenario.json")));
      return { root: path, game: newGame(entry, contents, config.game.packageDirectories) };
    }

    return { get data() { return current; }, publish, load, commit, close: () => closeSync(fd) };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
