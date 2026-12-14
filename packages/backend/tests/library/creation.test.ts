import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { LibraryDraftSchema, LibraryIndexSchema, type LibraryCommand, type LibraryDraft } from "@corvran/shared";
import { z } from "zod";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import { rolePrompt } from "../../src/agents/role-protocol";
import { openCatalog } from "../../src/library/catalog";

const baseURL = "https://creation-fixture.invalid/v1";
const model = "creation-fixture";
const apiKey = "fixture-credential-5342";
const setupTool = "session_zero";
const directories = ["d20", "daggerheart"].map((system) =>
  fileURLToPath(new URL(`../../../../plugins/${system}-system/`, import.meta.url)));

const wireRequest = z.object({
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  messages: z.tuple([
    z.object({ role: z.literal("system"), content: z.string() }),
    z.object({ role: z.literal("user"), content: z.string() }),
  ]),
  tools: z.array(z.object({ function: z.object({ name: z.string() }).passthrough() })),
});

async function creation() {
  // Assert the existing role protocol admits the setup-only grant before
  // importing the new service. The pre-feature failure is a denied grant.
  const prompt = rolePrompt.safeParse({
    instructions: "Guide Session Zero.", context: "Propose a draft.", grants: [setupTool],
    model, contextTokens: 8192, outputTokens: 512,
  });
  expect(prompt.success).toBe(true);
  return import("../../src/library/creation");
}

function completion(name: string, input: Record<string, unknown>) {
  const envelope = { id: "chatcmpl-creation", object: "chat.completion.chunk", created: 1, model };
  const chunks = [
    { ...envelope, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { ...envelope, choices: [{
      index: 0,
      delta: { tool_calls: [{
        index: 0, id: "call_creation", type: "function",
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

function controlledProvider(...turns: { name: string; input: Record<string, unknown> }[]) {
  const requests: z.infer<typeof wireRequest>[] = [];
  let attempts = 0;
  const provider: OpenCodeProvider = {
    baseURL, model, apiKey,
    async fetch(inputURL, init) {
      const request = new Request(inputURL, init);
      const turn = turns[attempts++];
      if (!turn || request.url !== `${baseURL}/chat/completions` || request.method !== "POST") {
        return new Response(null, { status: 400 });
      }
      requests.push(wireRequest.parse(await request.json()));
      return completion(turn.name, turn.input);
    },
  };

  function turnRequest(count: number) {
    expect(attempts).toBe(count);
    expect(requests).toHaveLength(count);
    const request = requests[count - 1];
    expect(request.tools.map(({ function: tool }) => tool.name)).toEqual([setupTool]);
    return request;
  }

  function prompt(count = 1) {
    const request = turnRequest(count);
    const text = request.messages.map(({ content }) => content).join("\n");
    expect(text).not.toContain(apiKey);
    return text;
  }

  return { provider, prompt, turnRequest };
}

const initialDraft: LibraryDraft = {
  id: "draft-private-fixture-2ad3", revision: 5, system: "daggerheart",
  title: "", character: "", sheet: "", world: "", artStyle: "", messages: [],
};

test("Session Zero uses only the selected plugin and carries draft changes through a resumed chat", async () => {
  const { converse } = await creation();
  const draft = structuredClone(initialDraft);
  const firstMessage = "I want to play a courier in a town of lantern makers.";
  const firstReply = "Who taught your courier to navigate the night roads?";
  const fields = {
    title: "The Lantern Roads", character: "Lark", sheet: "Lark, a level 1 courier.",
    world: "The lantern guild has lost its map, private-draft-world-f4a8.", artStyle: "Ink wash",
  };
  const first = controlledProvider({ name: setupTool, input: { reply: firstReply, ...fields } });
  const updated = await converse(draft, firstMessage, first.provider, AbortSignal.timeout(30_000), directories);
  const firstPrompt = first.prompt();
  expect(firstPrompt).toMatch(/Daggerheart/i);
  expect(firstPrompt).toMatch(/evasion|duality dice/i);
  expect(firstPrompt).toContain(firstMessage);
  expect(firstPrompt).not.toMatch(/SRD 5\.2/i);
  expect(firstPrompt).not.toContain(draft.id);
  expect(updated).toEqual({
    ...draft, ...fields, revision: 6,
    messages: [{ role: "user", text: firstMessage }, { role: "assistant", text: firstReply }],
  });
  expect(draft).toEqual(initialDraft);

  const secondMessage = "My aunt showed me which roads the lantern guild patrols.";
  const secondReply = "What does Lark owe their aunt?";
  const revisedFields = { ...fields, sheet: `${fields.sheet} Lark's aunt trained them.` };
  const second = controlledProvider({ name: setupTool, input: { reply: secondReply, ...revisedFields } });
  const beforeResume = structuredClone(updated);
  const resumed = await converse(updated, secondMessage, second.provider, AbortSignal.timeout(30_000), directories);
  const prompt = second.prompt();
  for (const input of [firstMessage, firstReply, fields.sheet, fields.world, secondMessage]) {
    expect(prompt).toContain(input);
  }
  expect(resumed).toEqual({
    ...beforeResume, ...revisedFields, revision: 7,
    messages: [...beforeResume.messages, { role: "user", text: secondMessage }, { role: "assistant", text: secondReply }],
  });
  expect(updated).toEqual(beforeResume);

  const unrelated = { ...structuredClone(initialDraft), id: "another-draft", system: "d20" };
  const forged = controlledProvider({ name: "gm_turn", input: { calls: JSON.stringify([{ name: "handoff" }]) } });
  await assert.rejects(converse(unrelated, "Let's make a d20 scout.", forged.provider,
    AbortSignal.timeout(30_000), directories), Error);
  const unrelatedPrompt = forged.prompt();
  expect(unrelatedPrompt).toMatch(/ability scores|proficiency bonus/i);
  for (const input of [draft.id, firstMessage, firstReply, fields.world, secondMessage]) {
    expect(unrelatedPrompt).not.toContain(input);
  }
  expect(unrelated).toEqual({ ...initialDraft, id: "another-draft", system: "d20" });
}, 95_000);

async function withStoredDraft(
  provider: OpenCodeProvider,
  run: (fixture: {
    begin: () => Promise<LibraryDraft>;
    chat: (draft: LibraryDraft, message: string, key?: string) => Promise<Response>;
    read: () => Promise<LibraryDraft | null>;
    readIndex: () => Promise<z.infer<typeof LibraryIndexSchema>>;
    reopen: (provider?: OpenCodeProvider) => Promise<void>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "aec-session-zero-"));
  const origin = "http://127.0.0.1:3000";
  const open = (provider: OpenCodeProvider) => openCatalog({
    authority: new URL(origin).host, browserOrigin: origin, root: undefined,
    socketPath: `${root}/unused.sock`, legacySocket: `${root}/unused-legacy.sock`,
    mode: "test-provider", provider,
    library: { root, sources: [], testRoot: root, hasProfileSave: false },
    game: {
      adventureID: "creation-fixture", system: "d20", packageDirectories: directories,
      world: "Unused fixture world",
      participants: [
        { id: "gm", name: "GM", role: "gm", controller: "agent" },
        { id: "player", name: "Player", role: "character", controller: "human" },
      ],
    },
  }, new AbortController().signal);
  let catalog: Awaited<ReturnType<typeof openCatalog>> | undefined;
  try {
    catalog = await open(provider);
    function request(command?: LibraryCommand) {
      assert.ok(catalog);
      return catalog.fetch(new Request(`${origin}/library`, command && {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(command),
      }));
    }
    async function readIndex() {
      const response = await request();
      expect(response.status).toBe(200);
      return LibraryIndexSchema.parse(await response.json());
    }
    await run({
      begin: async () => readDraft(await request({ kind: "begin", system: "daggerheart" })),
      chat: (draft, message, key = crypto.randomUUID()) => request({
        kind: "chat", id: draft.id, revision: draft.revision, key, message,
      }),
      read: async () => (await readIndex()).draft,
      readIndex,
      async reopen(nextProvider = provider) {
        await catalog?.close();
        catalog = undefined;
        catalog = await open(nextProvider);
      },
    });
  } finally {
    try {
      await catalog?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
}

async function readDraft(response: Response) {
  const body = await response.text();
  assert.equal(response.status, 200, body);
  return LibraryDraftSchema.parse(JSON.parse(body));
}

const biography = [
  "I grew up on a floating orchard run by a cooperative of bridge tenders. I learned to mend its ropes before I was tall enough to reach the pulley, and when the river rose I slept in a basket of dry rigging so I could hear the flood bell.",
  "One autumn someone cut the main rope during the lantern procession. I got the smallest children ashore using an old seed barge, but our pear trees drifted past the harbor and no one could afford to bring them back.",
  "Now I earn my meals repairing rooftop winches. I keep a list of everyone who helped in the flood and send them a pressed pear leaf each autumn. My former teacher gave me a brass key that opens something under the old ferry landing, but I have never been there at low tide.",
].join("\n\n");

const backstoryMessage = `${biography}\n\nI want the story to start in the harbor just before the water goes out. Please keep the flood rescue and the list of helpers on my character sheet, and leave the playbook choices for later.`;

const draftFields = { title: "", character: "", sheet: "", world: "", artStyle: "" };
const detailedProposal = {
  ...draftFields, character: biography,
  sheet: "Trade: rooftop winch repair. Equipment: rigging tools and a brass key. Connections: a former teacher, the bridge tenders' cooperative, and the neighbors who helped during the flood. The orchard is gone, but its surviving tenders still share out the first fruit of autumn. Keep class, traits, and other rules choices open until the player has reviewed the draft. Leave an open question about what the key unlocks.",
  world: "The harbor is built above the old river mouth, with ferries and floating gardens tied to its bridges. The abandoned ferry landing can only be approached on foot at low tide. The lantern procession still takes place every autumn.",
  reply: "The orchard rescue ties your character to both the river and the people around it. I've kept the brass key unresolved and left any rules choices open. The harbor just before low tide gives us a quiet place to start. Would you rather begin beside the old landing or at a busy winch workshop?",
};

test.skipIf(process.platform !== "linux").each(["", "Tern Vale"])(
  "Session Zero keeps biography prose on the stored sheet without changing the name %j",
  async (name) => {
    const firstReply = "I'll keep that name for your draft.";
    const proposal = { ...detailedProposal, title: name ? "The Last Ferry" : "" };
    const followUp = name ? "Start at the old landing, but leave the key's purpose open."
      : "Start at the old landing. Folks call me Moss Finch, but the ferry log says Reed Bell. Use the second name.";
    const followUpName = name ? "" : "Reed Bell";
    const revisedWorld = `${proposal.world} The opening scene starts at the old landing.`;
    const followUpReply = name ? "We'll start at the landing and leave the key a mystery."
      : "I've put Reed Bell on the draft. We'll start at the landing.";
    const fixture = controlledProvider(
      ...(name ? [{ name: setupTool, input: { ...draftFields, character: name, reply: firstReply } }] : []),
      { name: setupTool, input: proposal },
      { name: setupTool, input: { ...draftFields, character: followUpName, world: revisedWorld, reply: followUpReply } },
    );
    await withStoredDraft(fixture.provider, async ({ begin, chat, read, reopen }) => {
      let draft = await begin();
      let count = 0;
      if (name) {
        draft = await readDraft(await chat(draft, "People call me Kite Ash and Tern Vale. Use the latter in the draft."));
        expect(draft.character).toBe(name);
        fixture.prompt(++count);
      }
      const response = await chat(draft, backstoryMessage);
      expect(fixture.prompt(++count)).toContain(biography.slice(0, 100));
      const revised = await readDraft(response);
      expect(revised).toMatchObject({
        id: draft.id, system: draft.system, revision: draft.revision + 1,
        character: name, title: proposal.title, world: proposal.world, artStyle: "",
        messages: [...draft.messages,
          { role: "user", text: backstoryMessage }, { role: "assistant", text: proposal.reply }],
      });
      expect(revised.sheet).toContain(biography);
      expect(revised.sheet).toContain(proposal.sheet);
      const { messages: [systemMessage], tools } = fixture.turnRequest(count);
      const guidance = `${systemMessage.content}\n${JSON.stringify(tools)}`;
      expect(guidance).toMatch(/(?:name[- ]only|only[^.\n]{0,80}\bname\b|\bname\b[^.\n]{0,80}\bonly\b)/i);
      expect(guidance).toMatch(/(?:biography|backstory)[^.\n]{0,100}sheet|sheet[^.\n]{0,100}(?:biography|backstory)/i);

      await reopen();
      const stored = await read();
      expect(stored).toEqual(revised);
      assert.ok(stored);
      const next = await readDraft(await chat(stored, followUp));
      const context = z.object({
        draft: z.object({ character: z.string(), sheet: z.string() }),
        history: z.array(z.object({ role: z.string(), text: z.string() })),
        message: z.string(),
      }).parse(JSON.parse(fixture.turnRequest(++count).messages[1].content));
      expect(context).toMatchObject({
        draft: { character: name, sheet: stored.sheet }, message: followUp,
      });
      expect(context.history.slice(-2)).toEqual(stored.messages.slice(-2));
      expect(next).toEqual({
        ...stored, revision: stored.revision + 1, character: followUpName || name, world: revisedWorld,
        messages: [...stored.messages,
          { role: "user", text: followUp }, { role: "assistant", text: followUpReply }],
      });
      expect(await read()).toEqual(next);
      fixture.prompt(count);
    });
  },
  95_000,
);

function narrative(seed: string, length: number) {
  return `${`${seed} `.repeat(Math.ceil(length / (seed.length + 1))).slice(0, length - 1)}.`;
}

test.skipIf(process.platform !== "linux")("Session Zero trims output to fit the saved setup, but honors a separate input cap", async () => {
  const { converse, SessionZeroLimit } = await creation();
  const apocrypha = [fileURLToPath(new URL("../../../../plugins/apocrypha-system/", import.meta.url))];
  const draft: LibraryDraft = {
    ...initialDraft, system: "apocrypha", revision: 10, character: "Plover",
    sheet: narrative("Plover mends the sails and keeps watch from the harbor tower", 1332),
    world: narrative("The harbor tower rings a bell when boats return from the fog", 1599),
  };
  const message = "Add a warning about the fog.";
  const addition = "The fog silences bells.";
  const reply = "I added that warning to the world.";
  const fixture = controlledProvider({
    name: setupTool, input: { ...draftFields, world: `+=${addition}`, reply },
  });
  const provider = { ...fixture.provider, contextTokens: 8192, outputTokens: 4096 };
  const updated = await converse(draft, message, provider, AbortSignal.timeout(30_000), apocrypha);
  expect(updated).toEqual({
    ...draft, revision: 11, world: `${draft.world}\n\n${addition}`,
    messages: [{ role: "user", text: message }, { role: "assistant", text: reply }],
  });
  const request = fixture.turnRequest(1);
  const output = request.max_tokens ?? request.max_completion_tokens ?? 0;
  expect(output).toBeGreaterThan(512);
  expect(output).toBeLessThan(4096);
  const context = z.object({ draft: z.object({ sheet: z.string(), world: z.string() }) })
    .parse(JSON.parse(request.messages[1].content));
  expect(context.draft).toEqual({ sheet: draft.sheet, world: draft.world });
  expect(request.messages[0].content).toMatch(/reply[^.!?\n]*1,?000 characters/i);
  expect(request.tools[0].function.description).toMatch(/reply[^.!?\n]*1,?000 characters/i);

  const limited = { ...provider, contextTokens: 32_768, inputTokens: 4096 };
  await assert.rejects(
    converse(draft, message, limited, AbortSignal.timeout(30_000), apocrypha),
    (error) => error instanceof SessionZeroLimit && error.limit === "context",
  );
  fixture.turnRequest(1);
}, 65_000);

test.skipIf(process.platform !== "linux")("Session Zero grows and reviews a long draft without replaying its edits", async () => {
  const firstSheet = narrative("Plover repairs the harbor bells and owes a brass spool to the ferrymen", 1332);
  const firstWorld = narrative("At low tide the bell towers reveal a road to the stranded signal boat", 1883);
  const firstMessage = "Name me Plover. I repair bells, and my story starts beside a stranded boat.";
  const firstReply = "I've sketched Plover and the bell road. Who else knows how to reach the boat?";
  const additions = [
    {
      message: "Add the apprentice bellmaker and the crews who race across the road.",
      reply: "The apprentice can call in favors from the racing crews. What does she want from Plover?",
      sheet: narrative("The apprentice taught Plover to tune a cracked bell with a wax fork", 1450),
      world: narrative("The racing crews share a truce until the last bell sounds at high tide", 1450),
      title: "",
    },
    {
      message: "She wants help returning her mother's bell. That gives us enough to start.",
      reply: "How about The Last Bell Road? Select Review draft to check the setup or make any final edits.",
      sheet: narrative("Plover promised to carry the apprentice's missing bell back to the tower", 1450),
      world: narrative("The opening starts at the first racing marker before the tide returns", 1450),
      title: "The Last Bell Road",
    },
  ] as const;
  const finalMessage = "One last edit: the apprentice goes by Lumen.";
  const finalReply = "I added Lumen's name. You can review the draft whenever you're ready.";
  const finalNote = "The apprentice goes by Lumen.";
  const fixture = controlledProvider(
    { name: setupTool, input: { ...draftFields, character: "Plover", sheet: firstSheet, world: firstWorld, reply: firstReply } },
    ...additions.map(({ sheet, world, title, reply }) => ({
      name: setupTool, input: { ...draftFields, title, sheet: `+=${sheet}`, world: `+=${world}`, reply },
    })),
    { name: setupTool, input: { ...draftFields, sheet: `+=${finalNote}`, reply: finalReply } },
  );
  const capable = { ...fixture.provider, contextTokens: 32_768, outputTokens: 2_048 };
  await withStoredDraft(capable, async ({ begin, chat, read, readIndex, reopen }) => {
    const begun = await begin();
    let draft = await readDraft(await chat(begun, firstMessage));
    expect(draft).toEqual({
      ...begun, character: "Plover", sheet: firstSheet, world: firstWorld, revision: begun.revision + 1,
      messages: [{ role: "user", text: firstMessage }, { role: "assistant", text: firstReply }],
    });
    const request = fixture.turnRequest(1);
    expect(request.max_tokens ?? request.max_completion_tokens ?? 0).toBeGreaterThan(512);
    const guidance = request.messages[0].content;
    expect(`${guidance}\n${JSON.stringify(request.tools)}`).toContain("+=");
    const reviewAt = guidance.search(/\breview draft\b/i);
    expect(reviewAt).toBeGreaterThanOrEqual(0);
    const reviewGuidance = guidance.slice(Math.max(0, reviewAt - 400), reviewAt + 400);
    expect(reviewGuidance).toMatch(/(?:suggest|propose|offer)[^.!?\n]{0,70}\btitle\b/i);
    for (const readiness of [/\b(?:once|when|if)\b/i, /\bname\b/i, /\bsheet\b/i, /\bworld\b/i]) {
      expect(reviewGuidance).toMatch(readiness);
    }
    expect(reviewGuidance).toMatch(/playable|(?:start|begin|opening)[ -](?:play|scene|situation|premise|hook)|enough[^.!?\n]{0,60}(?:play|start|begin)/i);
    expect(reviewGuidance).toMatch(/conclude|wrap up|stop asking|(?:rather than|instead of)[^.!?\n]{0,30}(?:ask|continu)|(?:avoid|do not|don't)[^.!?\n]{0,70}(?:more|further|unnecessary|endless)[^.!?\n]{0,40}questions/i);
    expect(guidance).toMatch(/(?:art[^.!?\n]{0,40}optional|optional[^.!?\n]{0,40}art|(?:do not|don't|never) require[^.!?\n]{0,40}art)/i);

    const replayKey = crypto.randomUUID();
    let before = draft;
    for (const [index, { message, reply, sheet, world, title }] of additions.entries()) {
      before = draft;
      draft = await readDraft(await chat(before, message, index === additions.length - 1 ? replayKey : undefined));
      expect(draft).toEqual({
        ...before, revision: before.revision + 1, title: title || before.title,
        sheet: `${before.sheet}\n\n${sheet}`, world: `${before.world}\n\n${world}`,
        messages: [...before.messages, { role: "user", text: message }, { role: "assistant", text: reply }],
      });
      expect(draft.sheet.length).toBeGreaterThan(1600);
      expect(draft.world.length).toBeGreaterThan(1600);
      fixture.turnRequest(index + 2);
    }

    await reopen({ ...capable, contextTokens: 8192, outputTokens: 512 });
    expect(await read()).toEqual(draft);
    expect(await readDraft(await chat(before, additions[1].message, replayKey))).toEqual(draft);
    const finalKey = crypto.randomUUID();
    const rejected = await chat(draft, finalMessage, finalKey);
    expect(rejected.status).toBeGreaterThanOrEqual(400);
    expect(rejected.status).toBeLessThan(500);
    const { error } = z.object({ error: z.string() }).parse(await rejected.json());
    expect(error).toMatch(/context|budget|fit|too (?:long|large)/i);
    expect(error).toMatch(/try|shorten|smaller|reduce|larger|switch|review/i);
    expect(await read()).toEqual(draft);
    fixture.turnRequest(3);

    await reopen();
    const revised = await readDraft(await chat(draft, finalMessage, finalKey));
    const contextJSON = fixture.turnRequest(4).messages[1].content;
    expect(Buffer.byteLength(contextJSON)).toBeGreaterThan(8192);
    const context = z.object({
      draft: z.object({ sheet: z.string(), world: z.string() }),
      history: z.array(z.object({ role: z.string(), text: z.string() })),
      message: z.string(),
    }).parse(JSON.parse(contextJSON));
    expect(context).toMatchObject({
      draft: { sheet: draft.sheet, world: draft.world }, message: finalMessage,
    });
    expect(context.history.slice(-2)).toEqual(draft.messages.slice(-2));
    expect(revised).toEqual({
      ...draft, revision: draft.revision + 1, sheet: `${draft.sheet}\n\n${finalNote}`,
      messages: [...draft.messages, { role: "user", text: finalMessage }, { role: "assistant", text: finalReply }],
    });
    await reopen();
    expect(await readIndex()).toMatchObject({ draft: revised, adventures: [] });
  });
}, 155_000);

test.skipIf(process.platform !== "linux")("Session Zero does not publish malformed proposals", async () => {
  const invalidProposals = [
    { ...detailedProposal, unexpected: "Not an authorized draft field" },
    { ...detailedProposal, character: "Longname".repeat(16) },
    { ...detailedProposal, reply: "   " },
    { ...detailedProposal, reply: "x".repeat(1001) },
  ];
  const fixture = controlledProvider(...invalidProposals.map((input) => ({ name: setupTool, input })));
  await withStoredDraft(fixture.provider, async ({ begin, chat, read }) => {
    const draft = await begin();
    for (let attempt = 1; attempt <= invalidProposals.length; attempt++) {
      const response = await chat(draft, backstoryMessage);
      fixture.prompt(attempt);
      expect(response.ok).toBe(false);
      expect(await read()).toEqual(draft);
    }
  });
}, 155_000);
