import { z } from "zod";
import { tableTool, type Tool } from "../table/protocol";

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
} as const;

export type RoleTool = keyof typeof roleTools;

const roleTool = z.custom<RoleTool>((name) => typeof name === "string" && Object.hasOwn(roleTools, name));
const batch = z.array(tableTool).min(1).max(64);

export function turnCalls(input: unknown): Tool[] {
  const { calls } = z.object({ calls: z.string() }).strict().parse(input);
  return batch.parse(JSON.parse(calls));
}

export function validInput(name: RoleTool, input: unknown): boolean {
  if (name === "gm_turn" || name === "character_turn") {
    try {
      turnCalls(input);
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
  grants: z.array(roleTool).max(Object.keys(roleTools).length).readonly(),
  model: z.string().min(1),
  contextTokens: z.number().int().positive().safe(),
  outputTokens: z.number().int().positive().safe(),
});
export type RolePrompt = z.infer<typeof rolePrompt>;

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
