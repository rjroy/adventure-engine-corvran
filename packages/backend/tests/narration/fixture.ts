import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import { openGame } from "../../src/game";
import { openStore } from "../../src/storage";
import type { Participant, Tool } from "../../src/table";

const baseURL = "https://narration-fixture.invalid/v1";
const model = "narration-fixture";
const wireRequest = z.object({
  messages: z.tuple([
    z.object({ role: z.literal("system"), content: z.string() }),
    z.object({ role: z.literal("user"), content: z.string() }),
  ]),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })),
});

type Reply = { name: string; input: Record<string, string> };
type Scene = (input: { context: string; wire: string; grants: string[] }) => Reply | Response | Promise<Reply | Response>;

export function gmTurn(...calls: Tool[]): Reply {
  return { name: "gm_turn", input: { calls: JSON.stringify(calls) } };
}

function completion({ name, input }: Reply) {
  const envelope = { id: "chatcmpl-narration", object: "chat.completion.chunk", created: 1, model };
  const chunks = [
    { ...envelope, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { ...envelope, choices: [{
      index: 0,
      delta: { tool_calls: [{
        index: 0, id: "call_narration", type: "function",
        function: { name, arguments: JSON.stringify(input) },
      }] },
      finish_reason: null,
    }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { ...envelope, choices: [], usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 } },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

function controlledProvider(contextTokens: number) {
  let script: Scene[] = [];
  let failure: Error | undefined;
  const provider: OpenCodeProvider = {
    baseURL, model, apiKey: "test-only", contextTokens,
    async fetch(input, init) {
      try {
        const request = new Request(input, init);
        assert.equal(request.url, `${baseURL}/chat/completions`);
        const exchange = script.shift();
        assert.ok(exchange, "unexpected provider call");
        const wire = await request.text();
        const { messages: [, user], tools } = wireRequest.parse(JSON.parse(wire));
        const reply = await exchange({
          context: user.content, wire, grants: tools.map(({ function: tool }) => tool.name),
        });
        return reply instanceof Response ? reply : completion(reply);
      } catch (error) {
        // The adapter sanitizes provider failures, so rethrow fixture assertions in the test.
        failure ??= error instanceof Error ? error : new Error(String(error));
        return new Response(null, { status: 400 });
      }
    },
  };
  return {
    provider,
    stage(...scenes: Scene[]) {
      assert.equal(script.length, 0, "finish the current script before replacing it");
      script = scenes;
    },
    assertHealthy() {
      if (failure) throw failure;
    },
    assertDone() {
      assert.equal(script.length, 0, "expected every scripted GM and Narrator exchange to reach the provider");
    },
  };
}

type Game = Awaited<ReturnType<typeof openGame>>;
type Command = Parameters<Game["player"]["submit"]>[0];
type Fixture = Awaited<ReturnType<typeof fixture>>;

export async function submit(game: Game, key: string, intent: Command["intent"]) {
  const command = { key, intent, expectedRevision: (await game.player.snapshot()).sceneRevision };
  const receipt = await game.table.submit(command);
  assert.ok(receipt.ok && receipt.id, `expected a request receipt for ${key}`);
  return { command, receipt, requestID: receipt.id };
}

export async function drain(game: Game, script: Fixture["script"]) {
  for (let index = 0; index < 10; index++) {
    const actor = await game.table.step();
    script.assertHealthy();
    if (actor === null) {
      script.assertDone();
      return;
    }
  }
  assert.fail("game did not settle after ten steps");
}

async function fixture(root: string, options: { narrator: boolean; world: string; dice?: boolean; contextTokens?: number }) {
  const adventure = join(root, "adventure");
  const system = join(root, "system");
  await mkdir(adventure);
  if (options.dice) {
    await mkdir(system);
    await Promise.all([
      writeFile(join(system, "table-system.json"), JSON.stringify({
        id: "fixture", version: 1, bootstrap: "gm.md", introductions: { character: "player.md" },
        references: [], capabilities: ["dice"], checkDice: [{ label: "fixture", sides: 6 }],
      })),
      writeFile(join(system, "gm.md"), "Use a single fixture die for checks."),
      writeFile(join(system, "player.md"), "A check needs your acceptance before rolling."),
    ]);
  }
  const participants: Participant[] = [
    { id: "gm", name: "GM", role: "gm", controller: "agent" },
    { id: "kael", name: "Kael", role: "character", controller: "human" },
    { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
  ];
  if (options.narrator) participants.push({ id: "narrator", name: "Narrator", role: "narrator", controller: "agent" });
  const script = controlledProvider(options.contextTokens ?? 16_384);
  let draws = 0;
  return {
    script,
    draws: () => draws,
    async open() {
      const result = await openStore(adventure);
      assert.ok(result.status === "ready", `expected a writable fixture store, got ${result.status}`);
      const { store } = result;
      try {
        const game = await openGame({
          adventureID: "library", store, provider: script.provider,
          participants, world: options.world,
          system: options.dice ? "fixture" : "freeform",
          packageDirectories: options.dice ? [system] : [],
          random: () => { draws++; return 0.25; },
        });
        return {
          ...game, store,
          async close() {
            try {
              await game.close();
            } finally {
              store.close();
            }
          },
        };
      } catch (error) {
        store.close();
        throw error;
      }
    },
  };
}

export async function withFixture(options: Parameters<typeof fixture>[1], play: (fixture: Fixture) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "corvran-narration-"));
  try {
    await play(await fixture(root, options));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function replayedText(game: Awaited<ReturnType<Fixture["open"]>>) {
  const { cursor } = await game.player.snapshot();
  const stop = new AbortController();
  const events = game.player.events(0, AbortSignal.any([stop.signal, AbortSignal.timeout(2000)]));
  const text: string[] = [];
  try {
    for await (const event of events) {
      if (event.kind === "delivery") text.push(event.delivery.text);
      if (event.cursor === cursor) return text;
    }
    assert.fail("replay did not reach the snapshot cursor");
  } finally {
    stop.abort();
  }
}
