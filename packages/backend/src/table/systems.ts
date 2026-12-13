import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Role } from "./protocol";

export const SYSTEM_MANIFEST = "table-system.json";
export const DEFAULT_SYSTEM_DIRECTORIES: readonly string[] = [
  fileURLToPath(new URL("../../../../plugins/apocrypha-system/", import.meta.url)),
];

const stableId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);
const markdownPath = z.string().refine((path) =>
  path.endsWith(".md") && path.split("/").every((part) => /^[\w.-]+$/.test(part) && part !== "." && part !== ".."),
{ message: "Invalid Markdown reference path" });
const dice = z.object({ label: stableId, sides: z.number().int().min(2).max(1000) }).strict();

const manifestId = z.object({ id: stableId });
const manifestSchema = manifestId.extend({
  version: z.literal(1),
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

export async function resolveSystem(
  selection: string, directories: readonly string[] = DEFAULT_SYSTEM_DIRECTORIES,
): Promise<ResolvedSystem> {
  if (selection === "freeform") {
    return resolved("freeform", 1, "Freeform play. Adjudicate using the adventure's fiction.",
      "Freeform play. Describe what your character says or attempts.", [], []);
  }
  if (!stableId.safeParse(selection).success) throw new Error("Invalid or missing system selection");

  const matches: { root: string; manifest: unknown }[] = [];
  for (const directory of directories) {
    const root = await realpath(directory);
    const manifest: unknown = JSON.parse(await packageFile(root, SYSTEM_MANIFEST));
    if (manifestId.parse(manifest).id === selection) matches.push({ root, manifest });
  }
  if (matches.length > 1) throw new Error(`Ambiguous system selection: duplicate ID ${selection}`);
  const match = matches[0];
  if (!match) throw new Error(`System not installed: ${selection}`);

  const parsed = manifestSchema.safeParse(match.manifest);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`Invalid or incompatible system ${selection}: ${details}`);
  }
  const manifest = parsed.data;
  const checkDice = manifest.checkDice ?? [];
  if (manifest.capabilities.includes("dice") !== (checkDice.length > 0)) {
    throw new Error(`System ${selection} must declare both the dice capability and its check dice`);
  }
  if (new Set(checkDice.map((die) => die.label)).size !== checkDice.length) {
    throw new Error(`System ${selection} has duplicate die labels`);
  }
  if (new Set(manifest.references.map((ref) => ref.id)).size !== manifest.references.length) {
    throw new Error(`System ${selection} has duplicate reference IDs`);
  }
  const [gm, character, references] = await Promise.all([
    packageFile(match.root, manifest.bootstrap),
    packageFile(match.root, manifest.introductions.character),
    Promise.all(manifest.references.map(async ({ id, path, roles }) => ({
      id, roles, content: await packageFile(match.root, path),
    }))),
  ]);
  if (!gm.trim() || !character.trim()) throw new Error(`System ${selection} has an empty role introduction`);
  return resolved(selection, manifest.version, gm, character, checkDice, references);
}
