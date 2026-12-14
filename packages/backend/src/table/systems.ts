import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { LibrarySystem } from "@corvran/shared";
import { z } from "zod";
import type { Role } from "./protocol";

export const SYSTEM_MANIFEST = "table-system.json";
const pluginsRoot = fileURLToPath(new URL("../../../../plugins/", import.meta.url));

const stableId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const markdownPath = z.string().refine((path) =>
  path.endsWith(".md") && path.split("/").every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== ".."),
{ message: "Invalid Markdown reference path" });
const dice = z.object({ label: stableId, sides: z.number().int().min(2).max(1000) }).strict();

const manifestId = z.object({ id: stableId });
const manifestSchema = manifestId.extend({
  version: z.literal(1),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(500).optional(),
  bootstrap: markdownPath,
  introductions: z.object({ character: markdownPath }).strict(),
  references: z.array(z.object({
    id: stableId, path: markdownPath, roles: z.array(z.enum(["gm", "character"])).min(1),
  }).strict()),
  capabilities: z.array(z.literal("dice")).max(1),
  checkDice: z.array(dice).min(1).max(20).optional(),
}).strict();

export type Die = z.infer<typeof dice>;
type Reference = { id: string; content: string; roles: readonly Role[] };
type ManifestFile = { id: string; root: string; manifest: unknown };

export interface ResolvedSystem {
  readonly id: string;
  readonly version: number;
  readonly checkDice: readonly Die[];
  introduction(role: Role): string;
  references(role: Role): { id: string; text: string }[];
  reference(role: Role, id: string): string | null;
}

async function packageFile(root: string, path: string): Promise<string> {
  const filename = await realpath(resolve(root, path));
  const inside = relative(root, filename);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error(`System reference path escapes the package: ${path}`);
  }
  if (!(await stat(filename)).isFile()) throw new Error(`System path is not a file: ${path}`);
  return readFile(filename, "utf8");
}

function resolved(
  id: string, version: number, gm: string, character: string,
  checkDice: readonly Die[], references: readonly Reference[],
): ResolvedSystem {
  return {
    id, version, checkDice,
    introduction: (role) => role === "gm" ? gm : role === "character" ? character : "",
    references: (role) => references.filter((ref) => ref.roles.includes(role))
      .map(({ id, content }) => ({ id, text: content })),
    reference: (role, key) => references.find((ref) => ref.id === key && ref.roles.includes(role))?.content ?? null,
  };
}

async function installedDirectories() {
  const directories: string[] = [];
  const entries = await readdir(pluginsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const directory = resolve(pluginsRoot, entry.name);
    try {
      await lstat(resolve(directory, SYSTEM_MANIFEST));
      directories.push(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return directories.sort();
}

async function readManifests(directories?: readonly string[]): Promise<ManifestFile[]> {
  const manifests: ManifestFile[] = [];
  for (const directory of directories ?? await installedDirectories()) {
    const root = await realpath(directory);
    const manifest: unknown = JSON.parse(await packageFile(root, SYSTEM_MANIFEST));
    const { id } = manifestId.parse(manifest);
    if (id === "freeform") throw new Error("The freeform system ID is reserved");
    manifests.push({ id, root, manifest });
  }
  return manifests;
}

async function loadSystem({ id, root, manifest: raw }: ManifestFile) {
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`Invalid or incompatible system ${id}: ${details}`);
  }
  const manifest = parsed.data;
  const checkDice = manifest.checkDice ?? [];
  if (manifest.capabilities.includes("dice") !== (checkDice.length > 0)) {
    throw new Error(`System ${id} must declare both the dice capability and its check dice`);
  }
  if (new Set(checkDice.map((die) => die.label)).size !== checkDice.length) {
    throw new Error(`System ${id} has duplicate die labels`);
  }
  if (new Set(manifest.references.map((ref) => ref.id)).size !== manifest.references.length) {
    throw new Error(`System ${id} has duplicate reference IDs`);
  }
  const [gm, character, references] = await Promise.all([
    packageFile(root, manifest.bootstrap),
    packageFile(root, manifest.introductions.character),
    Promise.all(manifest.references.map(async ({ id, path, roles }) => ({
      id, roles, content: await packageFile(root, path),
    }))),
  ]);
  if (!gm.trim() || !character.trim()) throw new Error(`System ${id} has an empty role introduction`);
  return { manifest, system: resolved(id, manifest.version, gm, character, checkDice, references) };
}

export async function resolveSystem(selection: string, directories?: readonly string[]): Promise<ResolvedSystem> {
  if (selection === "freeform") {
    return resolved("freeform", 1, "Freeform play. Adjudicate using the adventure's fiction.",
      "Freeform play. Describe what your character says or attempts.", [], []);
  }
  if (!stableId.safeParse(selection).success) throw new Error("Invalid or missing system selection");
  const matches = (await readManifests(directories)).filter(({ id }) => id === selection);
  if (matches.length > 1) throw new Error(`Ambiguous system selection: duplicate ID ${selection}`);
  const match = matches[0];
  if (!match) throw new Error(`System not installed: ${selection}`);
  return (await loadSystem(match)).system;
}

export async function discoverSystems(directories?: readonly string[]): Promise<LibrarySystem[]> {
  const entries = await readManifests(directories);
  const seen = new Set<string>();
  const systems: LibrarySystem[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new Error(`Ambiguous system selection: duplicate ID ${entry.id}`);
    seen.add(entry.id);
    const { manifest: { id, name, description } } = await loadSystem(entry);
    const displayName = name ?? id.split("-").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
    systems.push({ id, name: displayName, description: description ?? `Table rules for ${displayName}.` });
  }
  return systems.sort((a, b) => a.id.localeCompare(b.id));
}
