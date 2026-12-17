import { z } from "zod";

const version = z.literal(1);
const counter = z.number().int().nonnegative().safe();
const text = z.string().trim().min(1);

// The wire allowlist mirrors the Table human intents, not the role tool API.
export const PlayerIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ask_gm"), text, source: z.literal("redraw").optional() }).strict(),
  z.object({ kind: z.literal("perform_action"), text }).strict(),
  z.object({
    kind: z.literal("say"),
    text,
    to: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
  }).strict(),
  z.object({ kind: z.literal("request_character_change"), text }).strict(),
  z.object({ kind: z.literal("wait") }).strict(),
  z.object({
    kind: z.literal("check_response"),
    id: z.string().min(1),
    choice: z.enum(["negotiate", "decline", "accept"]),
    text: text.optional(),
  }).strict(),
  z.object({ kind: z.literal("continue") }).strict(),
  z.object({ kind: z.literal("remember"), text }).strict(),
  z.object({ kind: z.literal("recall") }).strict(),
  z.object({ kind: z.literal("pause") }).strict(),
  z.object({ kind: z.literal("resume") }).strict(),
  z.object({ kind: z.literal("skip_narration"), narrationId: z.string().min(1) }).strict(),
]);

export const PlayerCommandSchema = z.object({
  key: text.max(256),
  expectedRevision: counter,
  intent: PlayerIntentSchema,
}).strict();

export const PlayerOutcomeDeliverySchema = z.object({
  id: z.string(),
  kind: z.enum(["observation", "answer", "refusal", "check_offer", "character_change"]),
  text: z.string(),
  request: z.string().optional(),
  check: z.string().optional(),
});

const playerInput = z.object({ id: text, text, request: text });
export const PlayerDeliverySchema = z.discriminatedUnion("kind", [
  PlayerOutcomeDeliverySchema,
  playerInput.extend({ kind: z.literal("say"), speaker: text }),
  playerInput.extend({ kind: z.literal("perform_action") }),
  playerInput.extend({ kind: z.literal("ask_gm"), private: z.literal(true) }),
]);

export const PlayerStateSchema = z.object({
  character: z.object({ id: z.string(), name: z.string(), sheet: z.string().optional() }),
  sceneRevision: counter,
  floor: z.enum(["human", "table", "paused"]),
  pending: z.boolean(),
  pauseReason: z.string().optional(),
  canSkipNarration: z.boolean().optional(),
  narrationId: z.string().uuid().optional(),
  memory: z.array(z.string()).readonly(),
  // Only the unanswered check for this human, not the Table's check records.
  activeCheck: z.object({ id: z.string(), difficulty: z.number().finite().optional() }).optional(),
});

export const PlayerSnapshotSchema = PlayerStateSchema.extend({
  version,
  cursor: counter,
  transcript: z.array(PlayerDeliverySchema).readonly(),
  // The game supplies only the introduction and references visible to the human's role.
  rules: z.object({
    introduction: z.string(),
    references: z.array(z.object({ id: z.string(), text: z.string() })),
  }).optional(),
});

const eventHeader = z.object({ version, cursor: counter });
export const PlayerEventSchema = z.discriminatedUnion("kind", [
  eventHeader.extend({ kind: z.literal("delivery"), delivery: PlayerDeliverySchema }),
  eventHeader.extend({ kind: z.literal("state"), state: PlayerStateSchema }),
]);

export const PlayerReceiptSchema = z.object({
  version,
  key: z.string(),
  status: z.literal("accepted"),
  requestId: z.string().optional(),
});

export const PlayerErrorSchema = z.object({
  version,
  error: z.object({
    code: z.enum(["invalid_request", "forbidden", "not_found", "command_conflict", "internal_error"]),
    message: z.string(),
  }),
});

export type PlayerIntent = z.infer<typeof PlayerIntentSchema>;
export type PlayerCommand = z.infer<typeof PlayerCommandSchema>;
export type PlayerDelivery = z.infer<typeof PlayerDeliverySchema>;
export type PlayerInputDelivery = Extract<PlayerDelivery, { kind: "say" | "perform_action" | "ask_gm" }>;
export type PlayerState = z.infer<typeof PlayerStateSchema>;
export type PlayerSnapshot = z.infer<typeof PlayerSnapshotSchema>;
export type PlayerEvent = z.infer<typeof PlayerEventSchema>;
export type PlayerReceipt = z.infer<typeof PlayerReceiptSchema>;
export type PlayerError = z.infer<typeof PlayerErrorSchema>;
export type PlayerErrorCode = PlayerError["error"]["code"];
