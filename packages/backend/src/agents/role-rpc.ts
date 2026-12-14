import { Rpc } from "@opencode/plugin";
import { z } from "zod";
import { rolePrompt, roleResult } from "./role-protocol";

export const pluginID = "corvran-role";
export const nativeModel = /^[\w.:-]+(?:\/[\w.:-]+)+$/;
const ticket = z.strictObject({ nonce: z.string().uuid() });

export const roleRpc = Rpc.define({
  id: pluginID,
  methods: {
    activate: {
      input: ticket.extend({ prompt: rolePrompt.extend({ model: z.string().regex(nativeModel) }) }),
      output: z.union([
        z.strictObject({
          result: roleResult, tokens: z.number().int().positive().safe(), output: z.number().int().nonnegative().safe(),
        }),
        z.strictObject({ failure: z.literal("provider-unavailable") }),
      ]),
    },
    cancel: { input: ticket, output: z.boolean() },
  },
  events: {},
});
