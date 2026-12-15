import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import { providerDiagnostic } from "./provider-diagnostics";
import { rolePrompt, roleResult } from "./role-protocol";

export const pluginID = "corvran-role";
export const nativeModel = /^[\w.:-]+(?:\/[\w.:-]+)+$/;
export const nativeGenerationTimeoutMs = 3 * 60_000;
const ticket = z.strictObject({ nonce: z.string().uuid() });
const usage = {
  tokens: z.number().int().positive().safe(),
  output: z.number().int().nonnegative().safe(),
};

export const roleRpc = Rpc.define({
  id: pluginID,
  methods: {
    activate: {
      input: ticket.extend({ prompt: rolePrompt.extend({ model: z.string().regex(nativeModel) }) }),
      output: z.union([
        z.strictObject({ result: roleResult, ...usage }),
        z.strictObject({ failure: z.literal("length"), estimatedInput: z.number().int().positive().safe(), ...usage }),
        z.strictObject({ failure: z.literal("provider-unavailable") }),
        z.strictObject({ failure: z.literal("provider"), diagnostic: providerDiagnostic }),
      ]),
    },
    cancel: { input: ticket, output: z.boolean() },
  },
  events: {},
});
