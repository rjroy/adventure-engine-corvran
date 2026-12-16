import { z } from "zod";
import { privateMemoryTools, sceneArtProposal, tableTool, worldMemoryTools, type Tool } from "../table/protocol";

const characterNameLimit = 120;
export const sessionZeroReplyLimit = 1000;
const narrativeEdit = z.string().trim().refine((text) => !text.startsWith("+=") || text.slice(2).trim().length > 0);

// The wire proposal is not the saved draft. Session Zero validates the size
// after applying edits against the current revision so it can report overflow.
const sessionZeroProposal = z.strictObject({
  title: z.string().max(120),
  character: z.string().max(characterNameLimit),
  sheet: narrativeEdit,
  world: narrativeEdit,
  artStyle: z.string().max(240),
  reply: z.string().trim().min(1).max(sessionZeroReplyLimit),
});

const sessionZeroBiographySpill = sessionZeroProposal.extend({
  // Require a sentence or paragraph boundary inside the text, not just an overlong label.
  character: z.string().trim().min(characterNameLimit + 1)
    .regex(/(?:\p{L}{2}[.!?]["'”’)]?\s+|\n\s*\n)\S/u),
});

export function readSessionZeroProposal(input: unknown) {
  const ordinary = sessionZeroProposal.safeParse(input);
  if (ordinary.success) return { ...ordinary.data, biography: "" };

  const spill = sessionZeroBiographySpill.safeParse(input);
  if (!spill.success) return;
  const { character: biography, sheet, ...fields } = spill.data;
  // Keep the misplaced prose and leave the saved name unchanged.
  return { ...fields, character: "", sheet, biography };
}

export const roleTools = {
  ask_gm: { description: "Ask the GM a private question.", fields: ["question"] },
  narrate: { description: "Submit the complete account the human will see.", fields: ["text"] },
  yield_turn: { description: "Yield without acting.", fields: [] },
  answer_question: {
    description: "Reply privately to a pending question by request ID.",
    fields: ["requestID", "reply"],
  },
  gm_turn: {
    description: "Submit one GM batch. calls is a JSON-encoded array of allowed Table operations.",
    fields: ["calls"],
  },
  character_turn: {
    description: "Submit one character batch. calls is a JSON-encoded array of allowed Table operations.",
    fields: ["calls"],
  },
  save_continuity: {
    description: "Save the replacement private continuity for this role.",
    fields: ["text"],
  },
  session_zero: {
    description: `Propose Session Zero edits and keep the player-facing reply brief (at most ${sessionZeroReplyLimit} characters). Put only the chosen name in character. Put biography, aliases and traits in sheet. For sheet and world, prefix new prose with += to append it; other nonempty text replaces the field. Use an empty string for unchanged or undecided fields.`,
    fields: sessionZeroProposal.keyof().options,
  },
} as const;

export type RoleTool = keyof typeof roleTools;

const roleTool = z.custom<RoleTool>((name) => typeof name === "string" && Object.hasOwn(roleTools, name));
const batch = z.array(tableTool).min(1).max(64);
const rawBatch = z.array(z.unknown()).min(1).max(64);
const sceneArtMarker = z.object({ name: z.literal("update_scene_art") });
type TableOperation = Exclude<Tool, { name: "update_scene_art" }>;

function decodeCalls(input: unknown): unknown {
  const { calls } = z.object({ calls: z.string() }).strict().parse(input);
  return JSON.parse(calls);
}

function gameplayCalls(input: unknown): TableOperation[] {
  return batch.parse(input).map((call) => {
    if (call.name === "update_scene_art") throw new Error("Artwork selection is only available in GM batches");
    return call;
  });
}

export function characterTurn(input: unknown): TableOperation[] {
  const calls = gameplayCalls(decodeCalls(input));
  if (calls.some(({ name }) => worldMemoryTools.some((tool) => tool === name))) {
    throw new Error("World memory operations are only available in GM batches");
  }
  if (calls.some(({ name }) => name === "roll_dice")) {
    throw new Error("Auxiliary dice are only available in GM batches");
  }
  return calls;
}

export function gmTurn(input: unknown) {
  const operations: unknown[] = [];
  const selections: unknown[] = [];
  for (const call of rawBatch.parse(decodeCalls(input))) {
    if (sceneArtMarker.safeParse(call).success) selections.push(call);
    else operations.push(call);
  }
  // Malformed or multiple art selections don't invalidate otherwise valid gameplay.
  // Count every selection before parsing so a malformed second one can't be ignored.
  // The cast authorizes the larger brief only for a human redraw. Ordinary
  // art still needs the shorter excerpt from a newly published observation.
  const choice = selections.length === 1 ? sceneArtProposal.safeParse(selections[0]) : undefined;
  const calls = gameplayCalls(operations);
  if (calls.some(({ name }) => privateMemoryTools.some((tool) => tool === name))) {
    throw new Error("Private memory operations are only available in character batches");
  }
  return { calls, scene: choice?.success ? choice.data.scene : undefined };
}

export function validInput(name: RoleTool, input: unknown): boolean {
  if (name === "session_zero") return readSessionZeroProposal(input) !== undefined;
  if (name === "gm_turn" || name === "character_turn") {
    try {
      if (name === "gm_turn") gmTurn(input);
      else characterTurn(input);
      return true;
    } catch {
      return false;
    }
  }
  const fields = roleTools[name].fields;
  return input !== null && typeof input === "object" && !Array.isArray(input)
    && Object.keys(input).length === fields.length
    && fields.every((field) => {
      if (!Object.hasOwn(input, field)) return false;
      const value: unknown = Reflect.get(input, field);
      return typeof value === "string" && value.trim().length > 0;
    });
}

// Daemon identities and credentials are not part of the role protocol.
export const rolePrompt = z.strictObject({
  instructions: z.string().min(1),
  context: z.string().min(1),
  grants: z.array(roleTool).max(Object.keys(roleTools).length).readonly().refine(
    (grants) => grants.length === 1 || !grants.includes("session_zero"),
    "Session Zero cannot be combined with other tools",
  ),
  model: z.string().min(1),
  contextTokens: z.number().int().positive().safe(),
  outputTokens: z.number().int().positive().safe(),
  exchange: z.strictObject({
    activations: z.number().int().positive().safe(),
    deadlineMs: z.number().positive().finite(),
  }).optional(),
  conciseRetry: z.literal(true).optional(),
});
export type RolePrompt = z.infer<typeof rolePrompt>;

export function exchangeGuidance(activations: number, timeMs: number) {
  return `\nRemaining activations (including current): ${activations}\nRemaining time (ms): ${timeMs}\nWhen low, finish and return control.`;
}

export const conciseRetryGuidance = "\n\nKeep your response concise and complete it within the output limit.";

export function roleInstructions(prompt: RolePrompt) {
  const { exchange } = prompt;
  const remainingMs = exchange
    ? Math.max(0, Math.ceil(exchange.deadlineMs - (performance.timeOrigin + performance.now())))
    : 0;
  return prompt.instructions + (exchange ? exchangeGuidance(exchange.activations, remainingMs) : "")
    + (prompt.conciseRetry ? conciseRetryGuidance : "");
}

export type WorkerInput =
  | { type: "start"; prompt: RolePrompt }
  | { type: "response"; body: string }
  | { type: "cancel" };

export const roleResult = z.strictObject({
  type: z.literal("result"),
  sessionID: z.string().min(1),
  parentID: z.null().optional(),
  outcome: z.enum(["proposed", "denied", "no-call"]),
  proposal: z.strictObject({
    sessionID: z.string().min(1),
    callID: z.string().regex(/^\S+$/),
    name: roleTool,
    input: z.unknown(),
  }).optional(),
});

export const workerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready") }),
  z.object({ type: z.literal("request"), sessionID: z.string().min(1), body: z.string() }),
  roleResult,
  z.object({
    type: z.literal("failure"),
    phase: z.enum(["startup", "session", "prompt", "generation", "shutdown"]),
  }),
]);

export type WorkerMessage = z.infer<typeof workerMessage>;
export type RoleResult = Extract<WorkerMessage, { type: "result" }>;
