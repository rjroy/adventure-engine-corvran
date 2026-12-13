import assert from "node:assert/strict";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import { openGame, type GameTable as Table, type OpenGameOptions } from "../../src/game";
import { openStore, type Store } from "../../src/storage";
import type { Tool } from "../../src/table";
import { completion, wireRequest } from "./provider-fixture";

const whisper = "Miriam whispers back: Meet me by the blue atlas.";
const glimpse = "Kael and Miriam exchange words you cannot hear.";
const suspicion = "I suspect the atlas conspiracy, but I only saw them whisper.";
const kaelJournal = "I still owe the ferryman a copper moon.";
const question = "Which stair leads to the east gallery?";
const reply = "You know the eastern stair ends behind a screen.";
const attempt = "I follow Kael down the eastern stair without drawing attention.";
const consequence = "Kael, you hear a second set of footsteps on the stairs.";

interface Exchange {
  actor: "gm" | "caldris";
  sees: readonly string[];
  excludes: readonly string[];
  calls: readonly Tool[];
}

function controlledProvider() {
  let respond: ((body: string) => Response) | undefined;
  const provider: OpenCodeProvider = {
    baseURL: "https://fixture.invalid/v1",
    apiKey: "test-only",
    model: "library",
    async fetch(input, init) {
      const request = new Request(input, init);
      assert.equal(request.url, "https://fixture.invalid/v1/chat/completions");
      assert.ok(respond, "unexpected provider request while the human has the floor");
      return respond(await request.text());
    },
  };
  return {
    provider,
    exchange: async (table: Table, { actor, sees, excludes, calls }: Exchange) => {
      let requests = 0;
      let failure: Error | undefined;
      const tool = actor === "gm" ? "gm_turn" : "character_turn";
      const otherTool = actor === "gm" ? "character_turn" : "gm_turn";
      respond = (body) => {
        requests++;
        try {
          const { messages, tools } = wireRequest.parse(JSON.parse(body));
          const input = messages.map(({ content }) => content).join("\n");
          for (const text of sees) assert.ok(input.includes(text), `${actor} input is missing ${text}`);
          for (const text of excludes) assert.ok(!body.includes(text), `${actor} provider request leaked ${text}`);
          assert.ok(tools.some(({ function: definition }) => definition.name === tool), `missing ${tool} grant`);
          assert.ok(!tools.some(({ function: definition }) => definition.name === otherTool), `unexpected ${otherTool} grant`);
          // Never issue the follow attempt unless the resumed provider input contains the private memory.
          return completion(tool, calls);
        } catch (error) {
          failure ??= error instanceof Error ? error : new Error(String(error));
          return new Response(null, { status: 400 });
        }
      };
      try {
        const activated = await table.step();
        if (failure) throw failure;
        assert.equal(requests, 1, `${actor} must reach the controlled provider through the SDK once`);
        assert.equal(activated, actor);
        assert.notEqual(table.humanView().floor, "paused", table.humanView().pauseReason);
      } finally {
        respond = undefined;
      }
    },
  };
}

type ExchangeRunner = ReturnType<typeof controlledProvider>["exchange"];

function currentRequest(table: Table) {
  const request = table.inspect().pending[0];
  assert.ok(request, "expected an outward request for the GM to resolve");
  return request.id;
}

async function record(table: Table, exchange: ExchangeRunner) {
  assert.deepEqual(await table.submit({
    key: "kael-journal", expectedRevision: table.humanView().sceneRevision,
    intent: { kind: "remember", text: kaelJournal },
  }), { ok: true });
  const text = "Miriam, can we talk alone?";
  const command = await table.submit({
    key: "kael-whisper", expectedRevision: table.humanView().sceneRevision,
    intent: { kind: "say", to: "miriam", text },
  });
  assert.ok(command.ok && command.id);
  await exchange(table, {
    actor: "gm", sees: [text], excludes: [kaelJournal],
    calls: [
      { name: "adjudicate", request: command.id, observations: [
        { to: "kael", text: whisper }, { to: "caldris", text: glimpse },
      ] },
      { name: "invite", character: "caldris" },
      { name: "invite", character: "miriam" },
    ],
  });
  await exchange(table, {
    actor: "caldris", sees: [glimpse], excludes: [whisper, kaelJournal],
    calls: [
      { name: "remember", text: suspicion },
      { name: "intent", intent: { kind: "ask_gm", text: question } },
    ],
  });
  await exchange(table, {
    actor: "gm", sees: [question], excludes: [suspicion, kaelJournal],
    calls: [{ name: "answer", request: currentRequest(table), text: reply }],
  });
  assert.equal(table.humanView().floor, "table", "the private reply must leave a runnable wake");
  await table.pause();
  assert.equal(table.humanView().floor, "paused");
}

async function resume(table: Table, exchange: ExchangeRunner, store: Store) {
  for (const [owner, text] of [["caldris", suspicion], ["kael", kaelJournal]] as const) {
    const journal = { kind: "character-journal", owner } as const;
    assert.ok((await store.readMarkdown(journal, { role: "character", character: owner }))?.includes(text));
    assert.equal(await store.readMarkdown(journal, { role: "gm" }), null);
  }
  assert.equal(table.humanView().floor, "paused", "the new daemon must restore the pause");
  assert.deepEqual(table.humanView().memory, [kaelJournal]);
  assert.deepEqual(table.humanView().inbox.map(({ text }) => text), [whisper]);
  assert.ok(table.inspect().invitations.some(({ character }) => character === "miriam"), "restore the competing invitation");
  assert.equal(await table.step(), null, "the pause must block the private wake");
  await table.resume();

  await exchange(table, {
    actor: "caldris", sees: [suspicion, reply, question], excludes: [whisper, kaelJournal],
    calls: [{ name: "intent", intent: { kind: "perform_action", text: attempt } }],
  });
  await exchange(table, {
    actor: "gm", sees: ["caldris", attempt], excludes: [suspicion, kaelJournal],
    calls: [
      { name: "adjudicate", request: currentRequest(table), observations: [{ to: "kael", text: consequence }] },
      { name: "handoff" },
    ],
  });

  const view = table.humanView();
  assert.equal(view.floor, "human");
  assert.equal(await table.step(), null, "Miriam's queued invitation must not cross the human handoff");
  assert.ok(table.inspect().invitations.some(({ character }) => character === "miriam"), "defer the invitation rather than consume it");
  assert.deepEqual(view.inbox.map(({ kind, text }) => ({ kind, text })), [
    { kind: "observation", text: whisper }, { kind: "observation", text: consequence },
  ]);
  for (const secret of [suspicion, glimpse, question, reply, attempt]) {
    assert.ok(!JSON.stringify(view).includes(secret), `human view leaked ${secret}`);
  }
}

const [, , phase, root] = process.argv;
assert.ok(root && (phase === "record" || phase === "resume"), "expected a phase and a fixture adventure root");
const result = await openStore(root);
assert.ok(result.status === "ready", `expected a writable adventure, got ${result.status}`);
const { store } = result;
try {
  const { provider, exchange } = controlledProvider();
  const options: OpenGameOptions = {
    store, provider, adventureID: "library",
    system: "freeform",
    world: "A quiet library with a gallery and an eastern stair.",
    participants: [
      { id: "gm", name: "GM", role: "gm", controller: "agent" },
      { id: "kael", name: "Kael", role: "character", controller: "human" },
      { id: "miriam", name: "Miriam", role: "character", controller: "agent" },
      { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
      { id: "guard", name: "Guard", role: "character", controller: "agent" },
    ],
  };
  const { table, close } = await openGame(options);
  try {
    if (phase === "record") await record(table, exchange);
    else await resume(table, exchange, store);
  } finally {
    await close();
  }
} finally {
  store.close();
}
