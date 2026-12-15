import { z } from "zod";

const id = z.string().max(128).regex(/^[a-z0-9][a-z0-9-]*$/);
// Existing Table profiles use the participantId grammar, not the manifest ID grammar.
const adventureId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const revision = z.number().int().nonnegative().safe();
const label = z.string().trim().min(1).max(120);
const artStyle = z.string().trim().max(240);
export const libraryDescriptionLimit = 16_000;

// Give each outer layer time to receive the inner layer's import result.
export const libraryWriteTimeoutMs = {
  ordinary: { daemon: 85_000, proxy: 90_000, browser: 90_000 },
  import: { daemon: 30 * 60_000, proxy: 30 * 60_000 + 30_000, browser: 31 * 60_000 },
} as const;

export const LibraryArtSchema = z.object({
  enabled: z.boolean(),
  status: z.enum(["off", "idle", "pending", "ready", "failed"]),
  version: z.string().min(1).max(128).nullable(),
}).strict();

export const LibraryAdventureSchema = z.object({
  id: adventureId, title: label, system: id, character: z.string().min(1), artStyle,
  lastPlayed: z.string().datetime().nullable(), art: LibraryArtSchema,
}).strict();

export const LibraryLegacySchema = z.object({
  id, title: label, system: id.nullable(), character: z.string().max(120),
}).strict();

export const LibrarySystemSchema = z.object({
  id, name: label, description: z.string().min(1).max(500),
}).strict();

const editing = { id, revision };
export const LibraryDraftSchema = z.object({
  ...editing, system: id, title: z.string().max(120), character: z.string().max(120),
  sheet: z.string().max(libraryDescriptionLimit), world: z.string().max(libraryDescriptionLimit), artStyle,
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]), text: z.string().min(1).max(1600),
  }).strict()).max(200),
}).strict();

export const LibraryIndexSchema = z.object({
  adventures: z.array(LibraryAdventureSchema),
  systems: z.array(LibrarySystemSchema),
  legacy: z.array(LibraryLegacySchema),
  draft: LibraryDraftSchema.nullable(),
}).strict();

const settings = { title: label, character: label, artStyle, artEnabled: z.boolean() };
const description = z.string().trim().min(1).max(libraryDescriptionLimit);
export const LibraryCommandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("begin"), system: id }).strict(),
  z.object({
    kind: z.literal("chat"), ...editing, message: z.string().trim().min(1).max(1600), key: z.string().uuid(),
  }).strict(),
  z.object({ kind: z.literal("discard"), ...editing }).strict(),
  z.object({
    kind: z.literal("create"), ...editing, ...settings, sheet: description, world: description,
  }).strict(),
  z.object({ kind: z.literal("import"), legacyId: id, system: id, ...settings }).strict(),
  z.object({ kind: z.literal("art"), id: adventureId, enabled: z.boolean(), artStyle }).strict(),
  z.object({ kind: z.literal("open"), id: adventureId }).strict(),
]);

export const LibraryOpenSchema = z.object({
  adventure: LibraryAdventureSchema, selection: z.string().uuid(),
}).strict();

export type LibraryArt = z.infer<typeof LibraryArtSchema>;
export type LibraryAdventure = z.infer<typeof LibraryAdventureSchema>;
export type LibraryLegacy = z.infer<typeof LibraryLegacySchema>;
export type LibrarySystem = z.infer<typeof LibrarySystemSchema>;
export type LibraryDraft = z.infer<typeof LibraryDraftSchema>;
export type LibraryIndex = z.infer<typeof LibraryIndexSchema>;
export type LibraryCommand = z.infer<typeof LibraryCommandSchema>;
export type LibraryOpen = z.infer<typeof LibraryOpenSchema>;
