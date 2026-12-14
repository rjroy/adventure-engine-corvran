import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import {
  LibraryAdventureSchema, LibraryCommandSchema, LibraryDraftSchema, LibraryIndexSchema, LibraryOpenSchema,
  PlayerCommandSchema, PlayerReceiptSchema, PlayerSnapshotSchema,
  type LibraryCommand, type LibraryOpen, type PlayerCommand,
} from "@corvran/shared";
import { z } from "zod";
import { completion, wireRequest } from "../game/provider-fixture";

const entry = join(import.meta.dir, "../../src/table-daemon.ts");
const origin = "http://127.0.0.1:3000";
const apiKey = "handoff-synthetic-provider-key";
const seedWorld = "HANDOFF_OTHER_ADVENTURE_WORLD";
const message = "Let's plan a courier adventure, not start play. HANDOFF_CHAT_ONLY";
const question = "What is the lantern guild's public sign?";
const answer = "You recognize a lantern with three slits.";
const proposed = {
  reply: "Lark is ready for review.",
  title: "The Lantern Routes",
  character: "Lark the Courier",
  sheet: "Lark carries the dusk route map.",
  world: "HANDOFF_SUPERSEDED_WORLD",
  artStyle: "",
};
const chosenWorld = "HANDOFF_CHOSEN_WORLD: the guild marks its doors with three slits.";

function setupCompletion(input: object = proposed) {
  const envelope = { id: "chatcmpl-handoff", object: "chat.completion.chunk", created: 1, model: "library" };
  const frames = [
    { ...envelope, choices: [{ index: 0, finish_reason: null, delta: {
      role: "assistant", tool_calls: [{
        index: 0, id: "call_handoff_setup", type: "function",
        function: { name: "session_zero", arguments: JSON.stringify(input) },
      }],
    } }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 } },
  ];
  return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

const failedSetupReplies = [
  {
    message: "Could Lark have a traveling companion?",
    status: 422,
    respond: () => setupCompletion({
      ...proposed,
      reply: "Here's a different draft.",
      character: { name: "Not a character string" },
    }),
  },
  {
    message: "Could we discuss the guild instead?",
    status: 503,
    respond: () => new Response(null, { status: 503 }),
  },
];
const setupReplies = [{ message, respond: setupCompletion }, ...failedSetupReplies];
const setupCalls = setupReplies.length;
const setupContext = z.object({ message: z.string() });

const gmContext = z.object({
  actor: z.object({ role: z.literal("gm") }),
  world: z.string(),
  roster: z.array(z.object({ controller: z.string(), name: z.string(), sheet: z.string().optional() })),
  request: z.object({ id: z.string(), intent: z.object({ kind: z.literal("ask_gm"), text: z.string() }) }),
});

function providerFixture() {
  let calls = 0;
  let failure: Error | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 30,
    async fetch(request) {
      calls++;
      try {
        assert.equal(request.method, "POST");
        assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
        assert.equal(request.headers.get("Authorization"), `Bearer ${apiKey}`);
        const raw = await request.text();
        assert.ok(!raw.includes(apiKey) && !raw.includes(seedWorld), "Provider prompt crossed an isolation boundary");
        const { messages, tools } = wireRequest.parse(JSON.parse(raw));
        const context = messages.at(-1)?.content;
        assert.ok(context);
        const grants = tools.map(({ function: tool }) => tool.name);
        const setupReply = setupReplies[calls - 1];
        if (setupReply) {
          assert.deepEqual(grants, ["session_zero"]);
          assert.equal(setupContext.parse(JSON.parse(context)).message, setupReply.message);
          return setupReply.respond();
        }
        assert.equal(calls, setupCalls + 1, "Unexpected provider call");
        assert.deepEqual(grants, ["gm_turn"]);
        assert.ok(!raw.includes("HANDOFF_CHAT_ONLY") && !raw.includes(proposed.world));
        const gm = gmContext.parse(JSON.parse(context));
        assert.ok(gm.world.includes(chosenWorld));
        assert.deepEqual(gm.roster.find(({ controller }) => controller === "human"), {
          controller: "human", name: proposed.character, sheet: proposed.sheet,
        });
        assert.equal(gm.request.intent.text, question);
        return completion("gm_turn", [{ name: "answer", request: gm.request.id, text: answer }]);
      } catch (error) {
        failure ??= error instanceof Error ? error : new Error(String(error));
        return new Response(null, { status: 400 });
      }
    },
  });
  return {
    server,
    check(expected?: number) {
      if (failure) throw failure;
      if (expected !== undefined) assert.equal(calls, expected);
    },
  };
}

function spawnDaemon(env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", entry], {
    env, stdin: "ignore", stdout: "ignore", stderr: "pipe",
  });
  return { child, logs: new Response(child.stderr).text() };
}

async function stopDaemon({ child }: ReturnType<typeof spawnDaemon>) {
  if (child.exitCode !== null || child.signalCode !== null) return child.exited;
  child.kill("SIGINT");
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 8000);
  try {
    return await child.exited;
  } finally {
    clearTimeout(watchdog);
  }
}

function playerPath(route: "snapshot" | "commands", { adventure, selection }: LibraryOpen) {
  return `/player/${route}?${new URLSearchParams({ adventure: adventure.id, selection })}`;
}

async function json<T>(response: Response, schema: z.ZodType<T, z.ZodTypeDef, unknown>, status = 200): Promise<T> {
  const data = await response.text();
  assert.equal(response.status, status, data);
  const payload: unknown = JSON.parse(data);
  return schema.parse(payload);
}

async function rejected(response: Response, status?: number) {
  const body = await response.text();
  if (status === undefined) assert.ok(response.status >= 400 && response.status < 500, body);
  else assert.equal(response.status, status, body);
  assert.ok(!body.includes(apiKey) && !body.includes(chosenWorld) && !body.includes(message));
  z.object({ error: z.string().min(1) }).strict().parse(JSON.parse(body));
}

test.skipIf(process.platform !== "linux")("Session Zero preserves a reviewed draft after failures and hands it off for play", async () => {
  const root = await mkdtemp(join(tmpdir(), "aec-handoff-"));
  let daemon: ReturnType<typeof spawnDaemon> | undefined;
  let fixture: ReturnType<typeof providerFixture> | undefined;
  try {
    const provider = providerFixture();
    fixture = provider;
    const profile = join(root, "profile");
    const config = join(profile, "library.json");
    const runtime = join(root, "run");
    const socket = join(runtime, "table.sock");
    const env = {
      HOME: join(root, "home"), TMPDIR: root, PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"),
      XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: runtime,
      CORVRAN_HOME: join(root, "legacy-home"), ADVENTURES_PATH: join(root, "legacy"),
      CORVRAN_TEST_PROVIDER: "1", CORVRAN_PROVIDER_BASE_URL: new URL("/v1", provider.server.url).href,
      CORVRAN_PROVIDER_MODEL: "library", CORVRAN_PROVIDER_API_KEY: apiKey, CORVRAN_PROVIDER_CONTEXT_TOKENS: "32768",
      TABLE_CONFIG_PATH: config, TABLE_SOCKET_PATH: socket, TABLE_LIBRARY_ROOT: profile, TABLE_BROWSER_ORIGIN: origin,
    };
    await Promise.all([env.HOME, runtime, join(profile, "seed"), env.ADVENTURES_PATH]
      .map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
    await writeFile(config, JSON.stringify({
      adventureID: "handoff-seed", adventureRoot: "./seed", system: "freeform", world: seedWorld,
      participants: [
        { id: "gm", name: "GM", role: "gm", controller: "agent" },
        { id: "seed", name: "Seed Player", role: "character", controller: "human" },
      ],
    }), { mode: 0o600 });

    function request(path: string, body?: LibraryCommand | PlayerCommand, timeout = 3000) {
      return fetch(`${origin}${path}`, {
        unix: socket, proxy: false, method: body ? "POST" : "GET",
        headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }) },
        body: body && JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      });
    }
    const post = (command: LibraryCommand) => request("/library", LibraryCommandSchema.parse(command), 40_000);
    const index = async () => json(await request("/library"), LibraryIndexSchema);
    async function launch() {
      const current = daemon = spawnDaemon(env);
      const deadline = performance.now() + 8_000;
      while (performance.now() < deadline) {
        if (current.child.exitCode !== null || current.child.signalCode !== null) {
          assert.fail(`Daemon exited before /library: ${await current.logs}`);
        }
        const response = await request("/library").catch(() => undefined);
        if (response) return json(response, LibraryIndexSchema);
        await Bun.sleep(25);
      }
      assert.fail("Daemon did not respond to /library");
    }

    const initial = await launch();
    const begun = await json(await post({ kind: "begin", system: "d20" }), LibraryDraftSchema);
    provider.check(0);
    const chat = { kind: "chat", id: begun.id, revision: begun.revision, message, key: crypto.randomUUID() } as const;
    const chatResponse = await post(chat);
    provider.check(1);
    const draft = await json(chatResponse, LibraryDraftSchema);
    assert.equal(draft.revision, begun.revision + 1);
    assert.deepEqual(draft.messages, [{ role: "user", text: message }, { role: "assistant", text: proposed.reply }]);
    assert.deepEqual(await json(await post(chat), LibraryDraftSchema), draft);
    await rejected(await post({ ...chat, key: crypto.randomUUID() }));
    provider.check(1);

    for (const [i, failure] of failedSetupReplies.entries()) {
      const response = await post({
        ...chat, revision: draft.revision, message: failure.message, key: crypto.randomUUID(),
      });
      provider.check(i + 2);
      await rejected(response, failure.status);
      assert.deepEqual(await index(), { ...initial, draft });
      provider.check(i + 2);
    }

    const previous = daemon;
    assert.ok(previous);
    assert.equal(await stopDaemon(previous), 0, await previous.logs);
    const resumed = await launch();
    assert.deepEqual(resumed.draft, draft);
    assert.deepEqual(resumed.adventures, initial.adventures);
    assert.deepEqual(await json(await post(chat), LibraryDraftSchema), draft);
    provider.check(setupCalls);
    const { id, revision, title, character, sheet, artStyle } = draft;
    const create = { kind: "create", id, revision, title, character, sheet, artStyle,
      world: chosenWorld, artEnabled: false } as const;
    const saved = await json(await post(create), LibraryAdventureSchema);
    assert.equal(saved.character, proposed.character);
    assert.equal(saved.system, begun.system);
    await rejected(await post(create));
    const afterCreate = await index();
    assert.equal(afterCreate.draft, null);
    assert.deepEqual(afterCreate.adventures.map(({ id }) => id).sort(),
      [...initial.adventures.map(({ id }) => id), saved.id].sort());
    const opened = await json(await post({ kind: "open", id: saved.id }), LibraryOpenSchema);
    assert.equal(opened.adventure.id, saved.id);
    const snapshotPath = playerPath("snapshot", opened);
    const snapshot = async () => {
      const value = await json(await request(snapshotPath), PlayerSnapshotSchema);
      const body = JSON.stringify(value);
      for (const secret of [seedWorld, chosenWorld, proposed.world, message, apiKey]) {
        assert.ok(!body.includes(secret), "Selected snapshot leaked private context");
      }
      assert.equal(value.character.name, proposed.character);
      assert.equal(value.character.sheet, proposed.sheet);
      return value;
    };
    const before = await snapshot();
    assert.match(before.rules?.introduction ?? "", /d20/i);
    assert.ok(!before.rules?.references.some(({ id }) => id === "gm-rules"));
    provider.check(setupCalls);

    const command = PlayerCommandSchema.parse({
      key: crypto.randomUUID(), expectedRevision: before.sceneRevision, intent: { kind: "ask_gm", text: question },
    });
    const accepted = await json(await request(playerPath("commands", opened), command), PlayerReceiptSchema, 202);
    assert.equal(accepted.key, command.key);
    assert.ok(accepted.requestId);
    const deadline = performance.now() + 35_000;
    while (performance.now() < deadline) {
      provider.check();
      const view = await snapshot();
      assert.notEqual(view.floor, "paused", view.pauseReason);
      if (view.transcript.some(({ kind, text, request }) =>
        kind === "answer" && text === answer && request === accepted.requestId)) {
        provider.check(setupCalls + 1);
        return;
      }
      await Bun.sleep(50);
    }
    assert.fail("The selected adventure did not deliver the controlled GM answer");
  } finally {
    try {
      if (daemon) await stopDaemon(daemon);
    } finally {
      await fixture?.server.stop(true);
      await rm(root, { force: true, recursive: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
}, 95_000);
