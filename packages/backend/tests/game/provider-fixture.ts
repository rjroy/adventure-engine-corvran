import assert from "node:assert/strict";
import { z } from "zod";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import type { RoleTool } from "../../src/agents/role-protocol";
import type { GameTable } from "../../src/game";
import type { Tool } from "../../src/table";

export const wireRequest = z.object({
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  messages: z.array(z.object({ content: z.string() })),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
});

type TurnTool = Extract<RoleTool, "gm_turn" | "character_turn">;

type CompletionOptions = { usage?: boolean | { promptTokens: number; completionTokens: number } };

export function completion(name: TurnTool, calls: readonly Tool[], options?: CompletionOptions): Response;
export function completion(name: "save_continuity", text: string, options?: CompletionOptions): Response;
export function completion(name: TurnTool | "save_continuity", output: readonly Tool[] | string, options: CompletionOptions = {}) {
  const input = typeof output === "string" ? { text: output } : { calls: JSON.stringify(output) };
  return toolCompletion(name, input, options);
}

export function toolCompletion(name: string, input: object, options: CompletionOptions = {}) {
  const envelope = { id: "chatcmpl-library", object: "chat.completion.chunk", created: 1, model: "library" };
  const chunks = [
    { ...envelope, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { ...envelope, choices: [{
      index: 0,
      delta: { tool_calls: [{
        index: 0, id: "call_library", type: "function",
        function: { name, arguments: JSON.stringify(input) },
      }] },
      finish_reason: null,
    }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  ];
  const { promptTokens, completionTokens } = typeof options.usage === "object"
    ? options.usage : { promptTokens: 64, completionTokens: 32 };
  const usage = { ...envelope, choices: [], usage: {
    prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens,
  } };
  const frames = options.usage === false ? chunks : [...chunks, usage];
  return new Response(frames.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

type Respond = (tool: string, input: string, wireBytes: number, maxOutput: number | undefined) => Response | Promise<Response>;

export function scriptedProvider(limits: Pick<OpenCodeProvider, "contextTokens" | "inputTokens" | "outputTokens"> = {}) {
  let respond: Respond | undefined;
  let failure: Error | undefined;
  const providerFailure = (): Error | undefined => failure;
  const provider: OpenCodeProvider = {
    baseURL: "https://fixture.invalid/v1",
    apiKey: "test-only",
    model: "library",
    ...limits,
    async fetch(input, init) {
      try {
        assert.ok(respond, "unexpected SDK request outside a scripted exchange");
        const request = new Request(input, init);
        assert.equal(request.url, "https://fixture.invalid/v1/chat/completions");
        const body = await request.text();
        const wire = wireRequest.parse(JSON.parse(body));
        assert.equal(wire.tools.length, 1);
        return await respond(
          wire.tools[0].function.name, wire.messages.map(({ content }) => content).join("\n"), Buffer.byteLength(body),
          wire.max_tokens ?? wire.max_completion_tokens,
        );
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        return new Response(null, { status: 400 });
      }
    },
  };

  async function drive<T>(script: Respond, run: () => Promise<T>) {
    failure = undefined;
    respond = script;
    try {
      const result = await run();
      const error = providerFailure();
      if (error instanceof Error) throw error;
      return result;
    } finally {
      respond = undefined;
    }
  }

  async function turn(table: GameTable, actor: "gm" | "caldris", script: Respond) {
    assert.equal(await drive(script, () => table.step()), actor);
  }

  async function batch(table: GameTable, grant: TurnTool, calls: readonly Tool[], check?: (input: string) => void) {
    let requests = 0;
    await turn(table, grant === "gm_turn" ? "gm" : "caldris", (tool, input) => {
      requests++;
      assert.equal(tool, grant);
      check?.(input);
      return completion(grant, calls);
    });
    assert.equal(requests, 1, `the SDK must call the controlled provider once with ${grant}`);
  }

  return { provider, drive, turn, batch };
}
