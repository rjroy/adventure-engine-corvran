import { z } from "zod";

export const participantId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const text = z.string().trim().min(1);
const id = z.string().min(1);

export const participantInput = z.discriminatedUnion("role", [
  z.strictObject({ id: participantId, name: text, role: z.literal("gm"), controller: z.literal("agent") }),
  z.strictObject({
    id: participantId, name: text, role: z.literal("character"),
    controller: z.enum(["human", "agent"]), sheet: z.string().optional(),
  }),
  z.strictObject({ id: participantId, name: text, role: z.literal("narrator"), controller: z.literal("agent") }),
]);

export type Participant = z.infer<typeof participantInput>;
export type Role = Participant["role"];

const askGM = z.strictObject({ kind: z.literal("ask_gm"), text });
export const characterIntent = z.discriminatedUnion("kind", [
  askGM,
  z.strictObject({ kind: z.literal("perform_action"), text }),
  z.strictObject({ kind: z.literal("say"), text, to: participantId.optional() }),
  z.strictObject({ kind: z.literal("request_character_change"), text }),
  z.strictObject({ kind: z.literal("wait") }),
  z.strictObject({
    kind: z.literal("check_response"), id, choice: z.enum(["negotiate", "decline", "accept"]),
    text: text.optional(),
  }),
]);

const humanIntent = z.union([
  characterIntent,
  askGM.extend({ source: z.literal("redraw").optional() }),
  z.strictObject({ kind: z.literal("continue") }),
  z.strictObject({ kind: z.literal("remember"), text }),
  z.strictObject({ kind: z.literal("recall") }),
  z.strictObject({ kind: z.literal("skip_narration"), narrationId: id }),
]);

export const humanCommand = z.strictObject({
  key: text.max(256),
  expectedRevision: z.number().int().nonnegative(),
  intent: humanIntent,
});

export type CharacterIntent = z.infer<typeof characterIntent>;
export type HumanCommand = z.infer<typeof humanCommand>;
export type HumanIntent = HumanCommand["intent"];

const targetedText = z.strictObject({ to: participantId, text });
export const sceneArtLimit = 600;
export const sceneArtExcerpt = text.max(sceneArtLimit);
export const sceneArtTool = z.strictObject({
  name: z.literal("update_scene_art"),
  scene: sceneArtExcerpt,
});
export const sceneArtBriefLimit = 2400;
export const sceneArtBrief = text.max(sceneArtBriefLimit);
export const sceneArtProposal = sceneArtTool.extend({ scene: sceneArtBrief });

export const privateMemoryTools = ["remember", "recall", "search_memory", "read_memory", "update_memory"] as const;
export const worldMemoryTools = ["search_world", "read_world", "update_world"] as const;
const offset = z.number().int().nonnegative().safe().optional();

export const diceRollId = text.max(64);
export const diceModifier = z.number().int().min(-1000).max(1000);
export const diceGroup = z.strictObject({
  count: z.number().int().min(1).max(20),
  sides: z.number().int().min(2).max(1000),
  label: text.max(64).optional(),
  modifier: diceModifier.optional(),
});
const diceGroups = z.array(diceGroup).min(1).max(8).refine(
  (groups) => groups.reduce((count, group) => count + group.count, 0) <= 64, "At most 64 dice per roll",
);

export const tableTool = z.discriminatedUnion("name", [
  targetedText.extend({ name: z.literal("observe") }),
  sceneArtTool,
  z.strictObject({ name: z.literal("answer"), request: id, text }),
  z.strictObject({ name: z.literal("refuse"), request: id, reason: text }),
  z.strictObject({
    name: z.literal("adjudicate"), request: id, world: z.string().optional(),
    observations: z.array(targetedText).optional(),
  }),
  z.strictObject({ name: z.literal("invite"), character: participantId }),
  z.strictObject({ name: z.literal("advance_scene") }),
  z.strictObject({ name: z.literal("handoff") }),
  z.strictObject({ name: z.literal("remember"), text }),
  z.strictObject({ name: z.literal("recall"), character: participantId.optional() }),
  z.strictObject({ name: z.literal("search_memory"), query: text.max(200) }),
  z.strictObject({ name: z.literal("read_memory"), id, offset }),
  z.strictObject({ name: z.literal("update_memory"), id, text }),
  z.strictObject({ name: z.literal("intent"), intent: characterIntent }),
  z.strictObject({ name: z.literal("search_world"), query: text.max(200), offset }),
  z.strictObject({ name: z.literal("read_world"), id: id.optional(), offset }),
  z.strictObject({ name: z.literal("update_world"), id: id.optional(), text }),
  z.strictObject({ name: z.literal("write_world"), text: z.string() }),
  z.strictObject({ name: z.literal("read_roster") }),
  z.strictObject({ name: z.literal("read_character"), character: participantId.optional() }),
  z.strictObject({ name: z.literal("change_character"), character: participantId, sheet: z.string(), text }),
  z.strictObject({ name: z.literal("create_character"), id: participantId, label: text, sheet: z.string() }),
  z.strictObject({ name: z.literal("system_reference"), id }),
  z.strictObject({ name: z.literal("offer_check"), request: id, difficulty: z.number().int().positive(), stakes: text }),
  z.strictObject({ name: z.literal("roll_check"), id }),
  z.strictObject({ name: z.literal("roll_dice"), id: diceRollId, groups: diceGroups }),
  z.strictObject({ name: z.literal("ask_gm"), question: text }),
  z.strictObject({ name: z.literal("narrate"), text }),
]);

export type Tool = z.infer<typeof tableTool>;
export type ToolName = Tool["name"];

export const replayableReadTools = [
  "search_world", "read_world", "read_roster", "read_character", "system_reference", "recall", "search_memory", "read_memory",
] as const satisfies readonly ToolName[];
export type ReplayableRead = Extract<Tool, { name: (typeof replayableReadTools)[number] }>;
export const checkpointReadLimit = 64;
const replayableReads: ReadonlySet<ToolName> = new Set(replayableReadTools);

export function isReplayableRead(tool: Tool): tool is ReplayableRead {
  return replayableReads.has(tool.name);
}
