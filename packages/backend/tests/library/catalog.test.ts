import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { test } from "bun:test";
import { LibraryCommandSchema, PlayerReceiptSchema, PlayerSnapshotSchema, type PlayerCommand } from "@corvran/shared";
import { z } from "zod";
import { completion, toolCompletion, wireRequest } from "../game/provider-fixture";

const repo = join(import.meta.dir, "../../../..");
const entry = join(repo, "packages/backend/src/table-daemon.ts");
const lostMines = join(repo, "adventures/lost-mines");
const origin = "http://127.0.0.1:3000";
const authority = new URL(origin).host;
const seedID = "catalog-seed";
const seedCharacter = "Seed Keeper";
const seedWorld = "CATALOG_PRIVATE_SEED_WORLD";
const seedAgentSheet = "CATALOG_PRIVATE_SEED_AGENT_SHEET";
const legacyCharacter = "# Ruin Scout\n\nA scout carrying a brass compass.\n";
const legacySecret = "CATALOG_PRIVATE_LEGACY_WORLD";
const legacyWorld = `# Ruins Fixture\n\n${legacySecret}\n`;
const linkedWorld = "# Hidden Source\n\nCATALOG_PRIVATE_LINK_TARGET\n";
const createdCharacter = "Lantern Warden";
const createdWorld = "CATALOG_PRIVATE_CREATED_WORLD";
const createdSheet = "CATALOG_PRIVATE_CREATED_HUMAN_SHEET";
const seedNote = "CATALOG_PRIVATE_SEED_JOURNAL";
const createdNote = "CATALOG_PRIVATE_CREATED_JOURNAL";
const rejectedNote = "CATALOG_REJECTED_COMMAND";
const privateText = [
  seedWorld, seedAgentSheet, legacySecret,
  "CATALOG_PRIVATE_LINK_TARGET", createdWorld, createdSheet, seedNote, createdNote, rejectedNote,
];

// Keep the HTTP contract executable before the implementation or its shared types exist.
const id = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
const art = z.object({
  enabled: z.boolean(),
  status: z.enum(["off", "idle", "pending", "ready", "failed"]),
  version: z.string().nullable(),
}).strict();
const adventure = z.object({
  id, title: z.string(), system: id, character: z.string(), artStyle: z.string(),
  lastPlayed: z.string().nullable(), art,
}).strict();
const draft = z.object({
  id, revision: z.number().int().nonnegative(), system: id, title: z.string(), character: z.string(),
  sheet: z.string(), world: z.string(), artStyle: z.string(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string() }).strict()),
}).strict();
const index = z.object({
  adventures: z.array(adventure),
  systems: z.array(z.object({ id, name: z.string().min(1), description: z.string().min(1) }).strict()),
  legacy: z.array(z.object({ id, title: z.string(), system: id.nullable(), character: z.string() }).strict()),
  draft: draft.nullable(),
}).strict();
const opened = z.object({ adventure, selection: z.string().uuid() }).strict();
const libraryError = z.object({ error: z.string().min(1) }).strict();
type Opened = z.infer<typeof opened>;

function spawnDaemon(env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", entry], {
    cwd: repo, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const logs = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then((output) => output.filter(Boolean).join("\n"));
  return { child, logs };
}

type Daemon = ReturnType<typeof spawnDaemon>;

async function stopDaemon({ child, logs }: Daemon, graceful: boolean) {
  if (child.exitCode === null && child.signalCode === null) child.kill(graceful ? "SIGINT" : "SIGKILL");
  if (!graceful) {
    await child.exited;
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const code = await Promise.race([
      child.exited,
      new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), 8_000); }),
    ]);
    assert.notEqual(code, "timeout", "Fixture did not stop after SIGINT");
    assert.equal(code, 0, await logs);
  } finally {
    clearTimeout(timer);
  }
}

interface SocketResponse {
  status: number | undefined;
  body: string;
}

function socketRequest(socketPath: string, path: string, command?: object, timeout = 3_000): Promise<SocketResponse> {
  const body = command === undefined ? undefined : JSON.stringify(command);
  return new Promise((resolve, reject) => {
    const outgoing = request({
      socketPath, path, agent: false, method: body === undefined ? "GET" : "POST",
      headers: {
        Host: authority,
        Origin: origin,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
      },
      signal: AbortSignal.timeout(timeout),
    }, (response) => {
      const status = response.statusCode;
      if (response.headers["content-type"]?.startsWith("text/event-stream")) {
        // A stale stream unexpectedly succeeded. Don't wait for the live body to close.
        resolve({ status, body: "" });
        response.destroy();
        return;
      }
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { text += chunk; });
      response.once("end", () => resolve({ status, body: text }));
      response.once("error", reject);
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

async function waitForCatalog({ child, logs }: Daemon, socket: string) {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Fixture exited before serving /library:\n${await logs}`);
    }
    try {
      // A running pre-library daemon should fail on its HTTP response, not on an import.
      return await socketRequest(socket, "/library");
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)
        || (error.code !== "ENOENT" && error.code !== "ECONNREFUSED")) throw error;
    }
    await Bun.sleep(25);
  }
  throw new Error("Fixture did not respond to /library");
}

function assertPrivate(response: SocketResponse, extra: readonly string[] = [], allowed: readonly string[] = []) {
  for (const text of [...privateText, ...extra]) {
    if (allowed.includes(text)) continue;
    assert.ok(!response.body.includes(text), `Response leaked ${text}`);
  }
}

function json<T>(
  response: SocketResponse, schema: z.ZodType<T, z.ZodTypeDef, unknown>, expectedStatus = 200,
): T {
  assert.equal(response.status, expectedStatus, response.body);
  const value: unknown = JSON.parse(response.body);
  return schema.parse(value);
}

function assertRejected(response: SocketResponse) {
  assert.ok(response.status !== undefined && response.status >= 400 && response.status < 500, response.body);
  assertPrivate(response);
}

async function writeLegacy(directory: string, world: string, sheet = legacyCharacter) {
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "world.md"), world, { mode: 0o600 });
  await writeFile(join(directory, "character.md"), sheet, { mode: 0o600 });
}

async function legacyContents(directory: string) {
  return {
    entries: (await readdir(directory)).sort(),
    world: await readFile(join(directory, "world.md")),
    character: await readFile(join(directory, "character.md")),
  };
}

async function withCatalog(run: (fixture: {
  root: string;
  legacyRoot: string;
  launch: (provider?: { url: URL; contextTokens: number }) => Promise<z.infer<typeof index>>;
  stop: () => Promise<void>;
  get: (path: string) => Promise<SocketResponse>;
  post: (path: string, command: object, timeout?: number) => Promise<SocketResponse>;
}) => Promise<void>, profileAdventureID = seedID) {
  const root = await mkdtemp("/tmp/opencode/corvran-catalog-");
  const daemons: Daemon[] = [];
  try {
    const home = join(root, "home");
    const runtime = join(root, "runtime");
    const profile = join(root, "profile");
    const config = join(profile, "library.json");
    const legacyRoot = join(root, "legacy");
    const socket = join(runtime, "player.sock");
    await Promise.all([home, runtime, join(profile, "library-data"), legacyRoot]
      .map((directory) => mkdir(directory, { mode: 0o700, recursive: true })));
    await writeFile(config, JSON.stringify({
      adventureID: profileAdventureID,
      adventureRoot: "./library-data",
      system: "freeform",
      world: seedWorld,
      participants: [
        { id: "gm", name: "GM", role: "gm", controller: "agent" },
        { id: "keeper", name: seedCharacter, role: "character", controller: "human" },
        { id: "hidden-agent", name: "Hidden Agent", role: "character", controller: "agent", sheet: seedAgentSheet },
      ],
    }), { mode: 0o600 });

    await run({
      root, legacyRoot,
      async launch(provider) {
        const daemon = spawnDaemon({
          HOME: home,
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_STATE_HOME: join(root, "state"),
          XDG_RUNTIME_DIR: runtime,
          TMPDIR: root,
          CORVRAN_HOME: join(root, "legacy-home"),
          ADVENTURES_PATH: legacyRoot,
          ...(provider ? {
            CORVRAN_TEST_PROVIDER: "1",
            CORVRAN_PROVIDER_BASE_URL: new URL("/v1", provider.url).href,
            CORVRAN_PROVIDER_MODEL: "library",
            CORVRAN_PROVIDER_API_KEY: "test-only",
            CORVRAN_PROVIDER_CONTEXT_TOKENS: String(provider.contextTokens),
          } : { CORVRAN_TEST_FIXTURE: "1" }),
          TABLE_SOCKET_PATH: socket,
          TABLE_BROWSER_ORIGIN: origin,
          TABLE_CONFIG_PATH: config,
          TABLE_LIBRARY_ROOT: profile,
        });
        daemons.push(daemon);
        return readIndex(await waitForCatalog(daemon, socket));
      },
      async stop() {
        const daemon = daemons.at(-1);
        assert.ok(daemon);
        await stopDaemon(daemon, true);
      },
      get: (path) => socketRequest(socket, path),
      post: (path, command, timeout) => socketRequest(socket, path, command, timeout),
    });
  } finally {
    try {
      await Promise.all(daemons.map((daemon) => stopDaemon(daemon, false)));
    } finally {
      await rm(root, { recursive: true, force: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
}

function readIndex(response: SocketResponse) {
  const value = json(response, index);
  if (value.draft === null) assertPrivate(response, ["hidden-agent"]);
  return value;
}

function playerPath(route: string, selection: Opened, params: Record<string, string> = {}) {
  return `/player/${route}?${new URLSearchParams({
    adventure: selection.adventure.id, selection: selection.selection, ...params,
  })}`;
}

function remember(expectedRevision: number, text: string): PlayerCommand {
  return { key: crypto.randomUUID(), expectedRevision, intent: { kind: "remember", text } };
}

function snapshot(response: SocketResponse, character: string, memory: readonly string[]) {
  const value = json(response, PlayerSnapshotSchema);
  assert.equal(value.character.name, character);
  assert.deepEqual(value.memory, memory);
  assertPrivate(response, ["hidden-agent"], character === createdCharacter ? [...memory, createdSheet] : memory);
  const scoped = JSON.stringify(value.transcript);
  assertPrivate({ ...response, body: scoped });
  return value;
}

test.skipIf(process.platform !== "linux")("catalog lists the existing save and bundled systems without private details", async () => {
  await withCatalog(async ({ launch, root, get }) => {
    const initial = await launch();
    assert.deepEqual(initial.adventures.map(({ id, character, system }) => ({ id, character, system })), [
      { id: seedID, character: seedCharacter, system: "freeform" },
    ]);
    assert.equal(initial.draft, null);
    const systems = initial.systems.map(({ id }) => id);
    for (const system of ["apocrypha", "d20", "daggerheart"]) assert.ok(systems.includes(system), `Missing system: ${system}`);
    assert.equal(new Set(systems).size, systems.length, "System IDs must be unique");
    const response = await get("/library");
    assertPrivate(response, [root, "hidden-agent"]);
    assertRejected(await get("/player/snapshot"));
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("catalog imports checkout and ADVENTURES_PATH stories without changing their sources", async () => {
  await withCatalog(async ({ launch, get, post, root, legacyRoot, stop }) => {
    const ruins = join(legacyRoot, "ruins-fixture");
    const oversized = join(legacyRoot, "oversized-fixture");
    const outside = join(root, "outside-legacy");
    const oversizedCharacter = "Oversized Archive Keeper";
    const oversizedSecret = "CATALOG_PRIVATE_OVERSIZED_LEGACY";
    await writeLegacy(ruins, legacyWorld);
    // Well inside the 512 KiB legacy file limit, but too large for mandatory GM context.
    await writeLegacy(oversized, `${oversizedSecret}\n${"a".repeat(256 * 1024)}\n`, `# ${oversizedCharacter}\n`);
    await writeLegacy(outside, linkedWorld);
    await symlink(outside, join(legacyRoot, "linked-adventure"), "dir");
    const sources = [lostMines, ruins, outside, oversized];
    const originals = await Promise.all(sources.map(legacyContents));
    const legacyEntries = (await readdir(legacyRoot)).sort();
    const initial = await launch();
    assert.deepEqual(initial.adventures.map(({ id }) => id), [seedID], "Discovery must not import");

    const mines = initial.legacy.find(({ character }) => character === "Tharivol Brightblade");
    assert.ok(mines, "The checkout's Lost Mines story was not discovered");
    assert.match(mines.title, /Lost Mines/i);
    assert.match(mines.character, /Tharivol Brightblade/);
    const synthetic = initial.legacy.find(({ character }) => character === "Ruin Scout");
    assert.ok(synthetic, "The ADVENTURES_PATH story was not discovered");
    assert.match(synthetic.title, /Ruins Fixture/i);
    assert.match(synthetic.character, /Ruin Scout/);
    assert.ok(!initial.legacy.some(({ title }) => /linked adventure/i.test(title)));
    const minesPrivateLine = originals[0].world.toString().split("\n").find((line) => line.startsWith("The frontier"));
    assert.ok(minesPrivateLine);
    assertPrivate(await get("/library"), [root, minesPrivateLine]);

    const importOptions = { kind: "import", system: "d20", artStyle: "Pencil sketch", artEnabled: false };
    for (const legacyId of ["linked-adventure", "../outside-legacy"]) {
      const response = await post("/library", { ...importOptions, legacyId, title: "Denied", character: "Denied" });
      assertRejected(response);
      assertPrivate(response, [root, outside, minesPrivateLine]);
      libraryError.parse(JSON.parse(response.body));
    }
    const tooLarge = initial.legacy.find(({ character }) => character === oversizedCharacter);
    assert.ok(tooLarge, "The legacy file is eligible for discovery by size");
    const rejected = await post("/library", {
      ...importOptions, legacyId: tooLarge.id, title: tooLarge.title, character: oversizedCharacter,
    });
    assertPrivate(rejected, [oversizedSecret, root]);
    const { error } = json(rejected, libraryError, 503);
    assert.match(error, /requires an available subscription/i);
    assert.deepEqual(readIndex(await get("/library")).adventures, initial.adventures);

    const imports = [];
    for (const [source, character] of [[mines, "Tharivol Brightblade"], [synthetic, "Ruin Scout"]] as const) {
      const response = await post("/library", { ...importOptions, legacyId: source.id, title: source.title, character });
      assertPrivate(response, [root, minesPrivateLine]);
      const imported = json(response, adventure);
      imports.push(imported);
      assert.equal(imported.title, source.title);
      assert.equal(imported.character, character);
      assert.equal(imported.system, "d20");
      assert.deepEqual(imported.art, { enabled: false, status: "off", version: null });
      const selection = json(await post("/library", { kind: "open", id: imported.id }), opened);
      assert.equal(selection.adventure.id, imported.id);
      const responseSnapshot = await get(playerPath("snapshot", selection));
      snapshot(responseSnapshot, character, []);
      assertPrivate(responseSnapshot, [root, minesPrivateLine]);
      if (source === synthetic) assert.match(responseSnapshot.body, /brass compass/);
    }
    const expected = [seedID, ...imports.map(({ id }) => id)].sort();
    assert.equal(new Set(expected).size, expected.length);
    await stop();
    const restarted = await launch();
    assert.deepEqual(restarted.adventures.map(({ id }) => id).sort(), expected);
    assert.deepEqual(await Promise.all(sources.map(legacyContents)), originals);
    assert.deepEqual((await readdir(legacyRoot)).sort(), legacyEntries);
    assert.ok((await lstat(join(legacyRoot, "linked-adventure"))).isSymbolicLink());
  });
}, 45_000);

test.skipIf(process.platform !== "linux")("legacy import expands referenced sheets and world details without copying unrelated files", async () => {
  await withCatalog(async ({ launch, get, post, root, legacyRoot }) => {
    const character = "Rook Archivist";
    const fullSheet = "LEGACY_REFERENCE_HUMAN_SHEET";
    const indexSecret = "LEGACY_REFERENCE_WORLD_INDEX";
    const locationSecret = "LEGACY_REFERENCE_GM_LOCATION";
    const questSecret = "LEGACY_REFERENCE_GM_QUEST";
    const clueSecret = "LEGACY_REFERENCE_GM_WITNESS";
    const traversalSecret = "LEGACY_REFERENCE_OUTSIDE_VIA_TRAVERSAL";
    const symlinkSecret = "LEGACY_REFERENCE_OUTSIDE_VIA_SYMLINK";
    const unrelatedSecret = "LEGACY_REFERENCE_UNLISTED_QUEST";
    const unlistedClue = "LEGACY_REFERENCE_UNLISTED_CLUE";
    const forbidden = [traversalSecret, symlinkSecret, unrelatedSecret, unlistedClue];
    const gmReferences = [indexSecret, locationSecret, questSecret, clueSecret];
    const privateWorld = [...gmReferences, ...forbidden];
    const source = join(legacyRoot, "flooded-archive");
    const world = [
      "# The Flooded Archive", "", indexSecret, "",
      "- Start at the [Gatehouse](locations/gatehouse.md).",
      "- Active quest: `quests/missing-keeper.md`.",
      "- A [witness's account](clues/witness.md) is for the GM.",
      "",
    ].join("\n");
    await writeLegacy(source, world, `# ${character}\n\nAn archivist. [Full sheet](characters/rook.md)\n`);
    for (const type of ["characters", "locations", "quests", "clues"]) {
      await mkdir(join(source, type), { mode: 0o700 });
    }
    const target = join(root, "outside-symlink.md");
    const documents = [
      [join(source, "characters/rook.md"), `# ${character}\n\n${fullSheet}\n`],
      [join(source, "locations/gatehouse.md"), `# Gatehouse\n\n${locationSecret}\n`],
      [join(source, "quests/missing-keeper.md"), `# The missing keeper\n\n${questSecret}\n`],
      [join(source, "quests/abandoned.md"), `# Unlisted quest\n\n${unrelatedSecret}\n`],
      [join(source, "clues/witness.md"), `# The gatehouse witness\n\n${clueSecret}\n`],
      [join(source, "clues/unlisted.md"), `# Unlisted clue\n\n${unlistedClue}\n`],
      [join(legacyRoot, "outside-reference.md"), traversalSecret],
      [target, symlinkSecret],
    ] as const;
    for (const [path, text] of documents) await writeFile(path, text, { mode: 0o600 });
    await symlink(target, join(source, "locations/shortcut.md"));

    const initial = await launch();
    const legacy = initial.legacy.find((item) => item.character === character);
    assert.ok(legacy, "The bootstrap character summary must support discovery");
    assertPrivate(await get("/library"), [...privateWorld, fullSheet, root]);

    const command = {
      kind: "import", legacyId: legacy.id, system: "d20",
      title: "The Flooded Archive", character, artStyle: "", artEnabled: false,
    };
    const response = await post("/library", command);
    assertPrivate(response, [...privateWorld, fullSheet, root]);
    const imported = json(response, adventure);
    async function assertSavedContents(id: string) {
      const storedPath = join(root, "profile", "saves", id, "scenario.json");
      const saved: unknown = JSON.parse(await readFile(storedPath, "utf8"));
      const contents = z.object({ world: z.string(), sheet: z.string() }).parse(saved);
      assert.ok(contents.sheet.includes(fullSheet), "Copy must preserve the referenced full sheet");
      for (const text of gmReferences) {
        assert.ok(contents.world.includes(text), `Copy must preserve the GM reference ${text}`);
        assert.ok(!contents.sheet.includes(text), `GM reference ${text} must not be moved to the player's sheet`);
      }
      for (const text of forbidden) {
        assert.ok(!contents.world.includes(text) && !contents.sheet.includes(text), `Copy included ${text}`);
      }
    }

    await assertSavedContents(imported.id);
    const openResponse = await post("/library", { kind: "open", id: imported.id });
    assertPrivate(openResponse, [...privateWorld, fullSheet, root]);
    const selected = json(openResponse, opened);
    const playerResponse = await get(playerPath("snapshot", selected));
    const player = snapshot(playerResponse, character, []);
    assert.ok(player.character.sheet?.includes(fullSheet), "The player must receive the full sheet");
    assertPrivate(playerResponse, [...privateWorld, root]);

    const beforeUnsafe = await get("/library");
    assertPrivate(beforeUnsafe, [...privateWorld, fullSheet, root]);
    const unsafeWorld = `${world}- [Old guide](../outside-reference.md)\n- [Shortcut](locations/shortcut.md)\n`;
    await writeFile(join(source, "world.md"), unsafeWorld, { mode: 0o600 });
    const refreshed = readIndex(await get("/library")).legacy.find((item) => item.character === character);
    const unsafe = await post("/library", {
      ...command, legacyId: refreshed?.id ?? legacy.id, title: "The Flooded Archive with unsafe references",
    });
    assertPrivate(unsafe, [...privateWorld, fullSheet, root]);
    if (unsafe.status === 200) {
      await assertSavedContents(json(unsafe, adventure).id);
    } else {
      assertRejected(unsafe);
      libraryError.parse(JSON.parse(unsafe.body));
      assert.deepEqual(readIndex(await get("/library")).adventures, readIndex(beforeUnsafe).adventures);
    }
    assert.equal(await readFile(join(source, "world.md"), "utf8"), unsafeWorld);
    for (const [path, text] of documents) assert.equal(await readFile(path, "utf8"), text);
    assert.ok((await lstat(join(source, "locations/shortcut.md"))).isSymbolicLink());
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("a large expanded legacy import can play its first turn with a capable provider", async () => {
  const character = "Canal Courier";
  const sheetPath = "characters/courier.md";
  const worldPath = "locations/canal.md";
  const sheetIndex = `# ${character}\n\n[Full sheet](${sheetPath})\n`;
  const worldIndex = `# Canal Crossing\n\n[Canal notes](${worldPath})\n`;
  const sheetDetails = `# Courier ledger\n\n${"The café ledger lists each courier.\n".repeat(315)}They carry a violet token.\n`;
  const worldDetails = `# Canal secrets\n\n${"The canal bends past a shuttered café.\n".repeat(780)}The east gate hides a brass latch.\n`;
  // About 43 KB after expanding the small legacy index files.
  const sheet = `${sheetIndex}\n\n## ${sheetPath}\n\n${sheetDetails}`;
  const world = `${worldIndex}\n\n## ${worldPath}\n\n${worldDetails}`;
  const question = "How do I open the east gate?";
  const answer = "Lift the latch.";
  let calls = 0;
  let providerFailure: unknown;
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      calls++;
      try {
        assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
        const raw = await request.text();
        const { messages, tools } = wireRequest.parse(JSON.parse(raw));
        assert.deepEqual(tools.map(({ function: tool }) => tool.name), ["gm_turn"]);
        const gm = z.object({
          world: z.string(),
          roster: z.array(z.object({ controller: z.string(), sheet: z.string().optional() })),
          request: z.object({ id: z.string(), intent: z.object({ kind: z.literal("ask_gm"), text: z.string() }) }),
        }).parse(JSON.parse(messages.at(-1)?.content ?? ""));
        assert.equal(gm.world, world);
        assert.equal(gm.roster.find(({ controller }) => controller === "human")?.sheet, sheet);
        assert.equal(gm.request.intent.text, question);
        return completion("gm_turn", [{ name: "answer", request: gm.request.id, text: answer }], {
          usage: { promptTokens: Math.ceil(Buffer.byteLength(raw) / 4), completionTokens: 32 },
        });
      } catch (error) {
        providerFailure = error;
        return new Response(null, { status: 400 });
      }
    },
  });
  try {
    await withCatalog(async ({ launch, legacyRoot, post, get }) => {
      const source = join(legacyRoot, "canal-crossing");
      await writeLegacy(source, worldIndex, sheetIndex);
      for (const directory of ["characters", "locations"]) await mkdir(join(source, directory), { mode: 0o700 });
      await writeFile(join(source, sheetPath), sheetDetails, { mode: 0o600 });
      await writeFile(join(source, worldPath), worldDetails, { mode: 0o600 });

      const initial = await launch({ url: provider.url, contextTokens: 131_072 });
      const legacy = initial.legacy.find((item) => item.character === character);
      assert.ok(legacy, "Discovery must list the legacy source before import");
      const command = {
        kind: "import", legacyId: legacy.id, system: "d20", title: legacy.title, character, artStyle: "", artEnabled: false,
      };
      const imported = json(await post("/library", command), adventure);
      const selected = json(await post("/library", { kind: "open", id: imported.id }), opened);
      const current = async () => {
        const response = await get(playerPath("snapshot", selected));
        assertPrivate(response, ["The east gate hides a brass latch."]);
        return snapshot(response, character, []);
      };
      const before = await current();
      assert.equal(before.character.sheet, sheet);
      assert.equal(calls, 0, "Import and open must not generate a turn");
      const turn: PlayerCommand = {
        key: crypto.randomUUID(), expectedRevision: before.sceneRevision, intent: { kind: "ask_gm", text: question },
      };
      const accepted = json(await post(playerPath("commands", selected), turn), PlayerReceiptSchema, 202);
      assert.ok(accepted.requestId);
      const deadline = performance.now() + 30_000;
      while (performance.now() < deadline) {
        const view = await current();
        if (providerFailure !== undefined) throw providerFailure;
        assert.notEqual(view.floor, "paused", view.pauseReason);
        if (view.transcript.some(({ kind, request, text }) =>
          kind === "answer" && request === accepted.requestId && text === answer)) {
          assert.equal(calls, 1);
          return;
        }
        await Bun.sleep(50);
      }
      assert.fail("The imported adventure did not deliver a GM answer");
    });
  } finally {
    await provider.stop(true);
  }
}, 75_000);

const migrationWindow = 32_768;
const migrationTimeout = 95_000;
const migrationCharacter = "Mira Vale";
const migrationTitle = "The Drowned Causeway";
const sheetIndex = `# ${migrationCharacter}\n\n[Full sheet](characters/mira.md)\n`;
const currentSheet = `# ${migrationCharacter}\r\n\r\nHP: 7/11  \r\nSlots: 1/3\r\nInventory: oil × 2; silver hook × 1\r\n`;
const exactMigrationSheet = `${sheetIndex}\n\n## characters/mira.md\n\n${currentSheet}`;
const presentSituation = "Mira stands at the eastern sluice as the second bell rings.";
const openingBriefing = "Resume at the eastern sluice at the second bell. The bridge warden is waiting for Mira.";
const firstQuestion = "What is happening at the sluice?";
const firstAnswer = "The second bell rings. The bridge warden turns to greet you.";
const journal = "I suspect the warden forged the tally, but I never saw the ledger.";
const unknownJournal = "UNATTRIBUTED_TALLY_SUSPICION";
const early = { query: "moon-key witness", detail: "The key was riveted beneath the seventh pier." };
const history = { query: "ferry oath", detail: "Mira promised to return the borrowed lantern after the flood." };
const archive = { query: "bellfounder pact", detail: "The bellfounder asked Mira to shelter two swallows." };
const narrativeMarkers = [early.detail, "The cinder gates opened at dawn.",
  "The third sentinel took off her bronze mask.", "The final boat waited for the bridge warden."];
const hiddenMigration = [early.detail, history.detail, archive.detail, journal, unknownJournal, openingBriefing];

function fieldNotes(section: string, lines: number) {
  return Array.from({ length: lines }, (_, i) =>
    `${section} ${i + 1}: The keeper watched the lanterns from the café beside the winding river.\n`).join("");
}

function migrationFiles(oversized: boolean) {
  return {
    "character.md": sheetIndex,
    "characters/mira.md": currentSheet,
    "world.md": [
      `# ${migrationTitle}`, presentSituation,
      ...(oversized ? ["[Chronicle](lore/causeway.md) and [Survey](lore/survey.md)."] : []),
      "",
    ].join("\n\n"),
    "history.md": `# Current session\n\nAbout the ${history.query}: ${history.detail}\nEarlier sheet: HP: 2/11.\n`,
    "past/scene-001.md": `# Archived session\n\nAbout the ${archive.query}: ${archive.detail}\n`,
    "characters/mira/journal.md": `# Mira's journal\n\n${journal}\n`,
    "characters/stranger/journal.md": `# Unsigned notes\n\n${unknownJournal}\n`,
    ...(oversized ? {
      // About 174 KB in one document and 221 KB overall, like the oversized campaign.
      "lore/causeway.md": `# Chronicle: ${early.query}\n\n` + narrativeMarkers.map((marker, i) =>
        `${marker}\n\n${fieldNotes(`Watch ${i + 1}`, 507)}\n`).join(""),
      "lore/survey.md": "# River survey\n\n" + fieldNotes("Survey", 548),
    } : {}),
  };
}

async function writeMigrationFixture(source: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    const path = join(source, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode: 0o600 });
  }
  return async (path = source) => {
    const expected = new Set(Object.keys(files));
    for (const name of Object.keys(files)) {
      for (let parent = dirname(name); parent !== "."; parent = dirname(parent)) expected.add(parent);
    }
    assert.deepEqual((await readdir(path, { recursive: true })).sort(), [...expected].sort());
    for (const [name, text] of Object.entries(files)) {
      assert.ok((await readFile(join(path, name))).equals(Buffer.from(text)), `Import changed ${name}`);
    }
  };
}

const migrationWire = wireRequest.extend({
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
});
const gmMigrationContext = z.object({
  world: z.string(),
  roster: z.array(z.object({ controller: z.string(), sheet: z.string().optional() })),
  request: z.object({ id: z.string(), intent: z.object({ kind: z.literal("ask_gm"), text: z.string() }) }),
  results: z.array(z.object({ call: z.object({ name: z.string() }), result: z.unknown() })),
});

function migrationProvider(root: string, { rejectLaterPass = false, requireBriefing = true } = {}) {
  const passes: string[] = [];
  let error: unknown;
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      try {
        assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
        const raw = await request.text();
        const wire = migrationWire.parse(JSON.parse(raw));
        const output = wire.max_tokens ?? wire.max_completion_tokens;
        assert.ok(output && Buffer.byteLength(raw) + output <= migrationWindow,
          "Provider call exceeded its context window");
        const context = wire.messages.at(-1)?.content ?? "";
        for (const secret of [journal, unknownJournal, root]) assert.ok(!raw.includes(secret),
          `GM provider input leaked ${secret}`);
        const names = wire.tools.map(({ function: tool }) => tool.name);
        if (names.includes("save_migration")) {
          assert.deepEqual(names, ["save_migration"]);
          passes.push(context);
          if (rejectLaterPass && passes.length >= 2) {
            return new Response(`Migration failed near ${early.detail} at ${root}`, { status: 400 });
          }
          const briefing = context.includes(presentSituation) || context.includes(openingBriefing)
            ? openingBriefing : "The current situation has not yet been established.";
          return toolCompletion("save_migration", { briefing });
        }

        assert.deepEqual(names, ["gm_turn"]);
        const gm = gmMigrationContext.parse(JSON.parse(context));
        assert.ok(gm.world.includes(openingBriefing) || (!requireBriefing && gm.world.includes(presentSituation)),
          "The GM did not receive the current situation");
        assert.ok(Buffer.byteLength(gm.world) < 4_096, "The opening briefing was not compact");
        assert.equal(gm.roster.find(({ controller }) => controller === "human")?.sheet, exactMigrationSheet);
        const { text } = gm.request.intent;
        const requestId = gm.request.id;
        if (text === firstQuestion) {
          for (const detail of [early.detail, history.detail, archive.detail]) {
            assert.ok(!raw.includes(detail), `Opening context included unrelated long-term detail: ${detail}`);
          }
          return completion("gm_turn", [{ name: "answer", request: requestId, text: firstAnswer }]);
        }

        const lookup = [early, history, archive].find(({ query }) => text === lookupQuestion(query));
        assert.ok(lookup, `Unexpected GM request: ${text}`);
        const read = gm.results.find(({ call }) => call.name === "read_world");
        if (read) {
          const record = z.object({ ok: z.literal(true), text: z.string() }).parse(read.result);
          assert.ok(record.text.includes(lookup.detail), `World read did not recover: ${lookup.detail}`);
          return completion("gm_turn", [{ name: "answer", request: requestId, text: lookupAnswer }]);
        }
        const search = gm.results.find(({ call }) => call.name === "search_world");
        if (search) {
          const { matches } = z.object({ ok: z.literal(true), matches: z.array(z.object({
            id: z.string().min(1), excerpt: z.string(),
          })) }).parse(search.result);
          assert.ok(matches[0], `World search did not find: ${lookup.query}`);
          return toolCompletion("gm_turn", { calls: JSON.stringify([{ name: "read_world", id: matches[0].id }]) });
        }
        return toolCompletion("gm_turn", { calls: JSON.stringify([{ name: "search_world", query: lookup.query }]) });
      } catch (failure) {
        error ??= failure;
        return new Response(null, { status: 400 });
      }
    },
  });
  return {
    passes,
    launchConfig: { url: provider.url, contextTokens: migrationWindow },
    check() { if (error !== undefined) throw error; },
    stop: () => provider.stop(true),
  };
}

const lookupQuestion = (query: string) => `Consult your notes about the ${query}.`;
const lookupAnswer = "I found the entry in my notes.";
type CatalogFixture = Parameters<Parameters<typeof withCatalog>[0]>[0];

async function playMigrationTurn(
  { get, post }: CatalogFixture, selected: Opened, provider: ReturnType<typeof migrationProvider>,
  question: string, answer: string,
) {
  async function current() {
    const response = await get(playerPath("snapshot", selected));
    assertPrivate(response, hiddenMigration.filter((secret) => secret !== journal));
    const view = json(response, PlayerSnapshotSchema);
    assert.equal(view.character.name, migrationCharacter);
    assert.equal(view.character.sheet, exactMigrationSheet);
    assert.ok(view.memory.some((note) => note.includes(journal)), "The owner's journal did not survive import");
    assertPrivate({ ...response, body: JSON.stringify(view.transcript) }, hiddenMigration);
    return view;
  }

  const before = await current();
  const receipt = await post(playerPath("commands", selected), {
    key: crypto.randomUUID(), expectedRevision: before.sceneRevision, intent: { kind: "ask_gm", text: question },
  } satisfies PlayerCommand);
  assertPrivate(receipt, hiddenMigration);
  const { requestId } = json(receipt, PlayerReceiptSchema, 202);
  assert.ok(requestId);
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    provider.check();
    const view = await current();
    assert.notEqual(view.floor, "paused", view.pauseReason);
    if (view.transcript.some(({ kind, request, text }) =>
      kind === "answer" && request === requestId && text === answer)) return;
    await Bun.sleep(50);
  }
  assert.fail(`The migrated adventure did not answer: ${question}`);
}

function migrationCommand(initial: z.infer<typeof index>) {
  const source = initial.legacy.find(({ character }) => character === migrationCharacter);
  assert.ok(source, "The legacy adventure must be discoverable");
  return LibraryCommandSchema.parse({
    kind: "import", legacyId: source.id, system: "d20", title: migrationTitle, character: migrationCharacter,
    artStyle: "", artEnabled: false,
  });
}

test.skipIf(process.platform !== "linux")("Library migrates an oversized chronicle and the GM retrieves an early detail after restart", async () => {
  await withCatalog(async (fixture) => {
    const { root, legacyRoot, launch, stop, get, post } = fixture;
    const files = migrationFiles(true);
    const source = join(legacyRoot, "drowned-causeway");
    const unchanged = await writeMigrationFixture(source, files);
    const provider = migrationProvider(root);
    try {
      const initial = await launch(provider.launchConfig);
      assertPrivate(await get("/library"), [...hiddenMigration, root]);
      const response = await post("/library", migrationCommand(initial), migrationTimeout);
      provider.check();
      assertPrivate(response, [...hiddenMigration, root]);
      const imported = json(response, adventure);
      const narrativePasses = provider.passes.filter((text) => /Watch [1-4] \d+:/.test(text));
      assert.ok(narrativePasses.length > 1, "The oversized chronicle must reach the agent in multiple bounded passes");
      assert.ok(narrativePasses.some((text) => /Watch 1 [1-9]:/.test(text)), "Migration skipped the start of the chronicle");
      assert.ok(narrativePasses.some((text) => /Watch 4 50[0-7]:/.test(text)), "Migration skipped the end of the chronicle");
      for (const { detail } of [history, archive]) {
        assert.ok(provider.passes.some((text) => text.includes(detail)), `Migration ignored historical evidence: ${detail}`);
      }
      await unchanged();
      async function open() {
        const openedResponse = await post("/library", { kind: "open", id: imported.id });
        assertPrivate(openedResponse, [...hiddenMigration, root]);
        return json(openedResponse, opened);
      }
      await playMigrationTurn(fixture, await open(), provider, firstQuestion, firstAnswer);

      const passesAtImport = provider.passes.length;
      await stop();
      // Retrieval must come from the imported save, not from reopening legacy files.
      const retained = join(root, "retained-original");
      await rename(source, retained);
      await launch(provider.launchConfig);
      assertPrivate(await get("/library"), [...hiddenMigration, root]);
      const reopened = await open();
      await playMigrationTurn(fixture, reopened, provider, lookupQuestion(early.query), lookupAnswer);
      assert.equal(provider.passes.length, passesAtImport, "Reopening must load the persisted conversion");
      await unchanged(retained);
    } finally {
      await provider.stop();
    }
  });
}, 150_000);

test.skipIf(process.platform !== "linux")("Library migration retains history even when the current indexes fit", async () => {
  await withCatalog(async (fixture) => {
    const { root, legacyRoot, launch, post } = fixture;
    await writeMigrationFixture(join(legacyRoot, "drowned-causeway"), migrationFiles(false));
    const provider = migrationProvider(root, { requireBriefing: false });
    try {
      const response = await post("/library", migrationCommand(await launch(provider.launchConfig)), migrationTimeout);
      provider.check();
      assertPrivate(response, [...hiddenMigration, root]);
      const imported = json(response, adventure);
      const selected = json(await post("/library", { kind: "open", id: imported.id }), opened);
      await playMigrationTurn(fixture, selected, provider, lookupQuestion(history.query), lookupAnswer);
      await playMigrationTurn(fixture, selected, provider, lookupQuestion(archive.query), lookupAnswer);
    } finally {
      await provider.stop();
    }
  });
}, 165_000);

test.skipIf(process.platform !== "linux")("Library does not publish a partial adventure when a later migration pass fails", async () => {
  await withCatalog(async ({ root, legacyRoot, launch, stop, get, post }) => {
    const unchanged = await writeMigrationFixture(join(legacyRoot, "drowned-causeway"), migrationFiles(true));
    const provider = migrationProvider(root, { rejectLaterPass: true });
    try {
      const initial = await launch(provider.launchConfig);
      async function savedEntries() {
        return (await readdir(join(root, "profile", "saves")).catch((error: unknown) => {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
          throw error;
        })).sort();
      }
      const originalSaves = await savedEntries();
      const response = await post("/library", migrationCommand(initial), migrationTimeout);
      provider.check();
      assert.ok(provider.passes.length >= 2, "Failure must occur after an accepted migration pass");
      assert.ok(response.status && response.status >= 400 && response.status < 600, response.body);
      libraryError.parse(JSON.parse(response.body));
      assertPrivate(response, [...hiddenMigration, root]);
      assert.deepEqual(readIndex(await get("/library")).adventures, initial.adventures);
      assert.deepEqual(await savedEntries(), originalSaves);
      await stop();
      assert.deepEqual((await launch(provider.launchConfig)).adventures, initial.adventures);
      await unchanged();
    } finally {
      await provider.stop();
    }
  });
}, 120_000);

test.skipIf(process.platform !== "linux")("catalog discovers underscore slugs and opens an existing underscore adventure ID", async () => {
  const profileID = "my_campaign";
  await withCatalog(async ({ launch, stop, get, post, legacyRoot }) => {
    const stories = [
      { directory: "ruins_under_ice", title: "Ruins Under Ice", character: "Underscore Scout",
        sheet: "LEGACY_UNDERSCORE_SCOUT_SHEET", world: "LEGACY_PRIVATE_ICE_RUINS" },
      { directory: "_my_campaign", title: "Harbor Watch", character: "Harbor Scout",
        sheet: "LEGACY_LEADING_UNDERSCORE_SCOUT_SHEET", world: "LEGACY_PRIVATE_HARBOR_WATCH" },
    ];
    for (const story of stories) {
      await writeLegacy(join(legacyRoot, story.directory), `# ${story.title}\n\n${story.world}\n`,
        `# ${story.character}\n\n${story.sheet}\n`);
    }
    const initial = await launch();
    assert.ok(initial.adventures.some(({ id }) => id === profileID), "The existing profile ID must be preserved");
    const worlds = stories.map(({ world }) => world);
    assertPrivate(await get("/library"), [...worlds, ...stories.map(({ sheet }) => sheet)]);
    for (const story of stories) {
      const legacy = initial.legacy.find(({ character }) => character === story.character);
      assert.ok(legacy, `Legacy folder ${story.directory} must be discoverable`);
      const imported = json(await post("/library", {
        kind: "import", legacyId: legacy.id, system: "d20",
        title: story.title, character: story.character, artStyle: "", artEnabled: false,
      }), adventure);
      assert.notEqual(imported.id, profileID, "An imported legacy folder must not replace the profile adventure");
      const selected = json(await post("/library", { kind: "open", id: imported.id }), opened);
      const response = await get(playerPath("snapshot", selected));
      assert.ok(snapshot(response, story.character, []).character.sheet?.includes(story.sheet));
      assertPrivate(response, [...worlds, ...stories.filter((other) => other !== story).map(({ sheet }) => sheet)]);
    }

    const openProfile = async () => {
      const selection = json(await post("/library", { kind: "open", id: profileID }), opened);
      assert.equal(selection.adventure.id, profileID);
      return selection;
    };
    const selected = await openProfile();
    const before = snapshot(await get(playerPath("snapshot", selected)), seedCharacter, []);
    const command = remember(before.sceneRevision, seedNote);
    const receipt = await post(playerPath("commands", selected), command);
    assert.equal(json(receipt, PlayerReceiptSchema, 202).key, command.key);
    snapshot(await get(playerPath("snapshot", selected)), seedCharacter, [seedNote]);

    await stop();
    await launch();
    const reopened = await openProfile();
    snapshot(await get(playerPath("snapshot", reopened)), seedCharacter, [seedNote]);
  }, profileID);
}, 45_000);

test.skipIf(process.platform !== "linux")("a stale legacy ID never imports a different source after a slug collision", async () => {
  await withCatalog(async ({ launch, get, post, legacyRoot }) => {
    const originalName = "Original Mines Explorer";
    const newName = "New Mines Explorer";
    const originalSheet = `# ${originalName}\n\nCarries a silver lantern.\n`;
    const newSheet = `# ${newName}\n\nCarries a copper lantern.\n`;
    await writeLegacy(join(legacyRoot, "lost-mines-2"), "# Original user mines\n", originalSheet);
    const before = await launch();
    const bundled = before.legacy.find(({ character }) => character === "Tharivol Brightblade");
    const original = before.legacy.find(({ character }) => character === originalName);
    assert.ok(bundled, "The bundled Lost Mines must be discoverable");
    assert.ok(original, "The original user story must be discoverable");
    assert.notEqual(bundled.id, original.id);

    await writeLegacy(join(legacyRoot, "lost-mines"), "# Later user mines\n", newSheet);
    const refreshed = readIndex(await get("/library"));
    const refreshedBundled = refreshed.legacy.find(({ character }) => character === bundled.character);
    const refreshedOriginal = refreshed.legacy.find(({ character }) => character === originalName);
    const added = refreshed.legacy.find(({ character }) => character === newName);
    assert.ok(refreshedBundled);
    assert.ok(refreshedOriginal);
    assert.ok(added);
    assert.equal(new Set([refreshedBundled.id, refreshedOriginal.id, added.id]).size, 3);

    const command = {
      kind: "import", legacyId: original.id, system: "d20",
      title: "The original user story", character: originalName, artStyle: "", artEnabled: false,
    };
    const stale = await post("/library", command);
    if (stale.status !== 200) {
      assertRejected(stale);
      libraryError.parse(JSON.parse(stale.body));
      assert.deepEqual(readIndex(await get("/library")).adventures, before.adventures);
    }
    const imported = json(stale.status === 200 ? stale : await post("/library", {
      ...command, legacyId: refreshedOriginal.id,
    }), adventure);
    const selected = json(await post("/library", { kind: "open", id: imported.id }), opened);
    const copied = snapshot(await get(playerPath("snapshot", selected)), originalName, []);
    assert.match(copied.character.sheet ?? "", /silver lantern/, "The copy must come from the originally listed source");
    assert.doesNotMatch(copied.character.sheet ?? "", /copper lantern/);
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("catalog resumes and discards drafts, then isolates created saves and player selections across restart", async () => {
  await withCatalog(async ({ launch, stop, get, post }) => {
    await launch();
    const open = async (id: string) => {
      const response = await post("/library", { kind: "open", id });
      assertPrivate(response);
      const selection = json(response, opened);
      assert.equal(selection.adventure.id, id);
      return selection;
    };
    const start = await open(seedID);
    const seed = snapshot(await get(playerPath("snapshot", start)), seedCharacter, []);
    const seedCommand = remember(seed.sceneRevision, seedNote);
    const seedReceipt = await post(playerPath("commands", start), seedCommand);
    assertPrivate(seedReceipt);
    assert.equal(json(seedReceipt, PlayerReceiptSchema, 202).key, seedCommand.key);

    const first = json(await post("/library", { kind: "begin", system: "d20" }), draft);
    assert.equal(first.system, "d20");
    assert.deepEqual(readIndex(await get("/library")).draft, first);
    await stop();
    const afterRestart = await launch();
    assert.deepEqual(afterRestart.draft, first, "A draft must be resumable after restarting");
    assert.deepEqual(afterRestart.adventures.map(({ id }) => id), [seedID], "Beginning setup must not create a save");
    assertRejected(await get(playerPath("snapshot", start)));
    assert.deepEqual(
      json(await post("/library", { kind: "discard", id: first.id, revision: first.revision }),
        z.object({ ok: z.literal(true) }).strict()),
      { ok: true },
    );
    assert.equal(readIndex(await get("/library")).draft, null);

    const next = json(await post("/library", { kind: "begin", system: "daggerheart" }), draft);
    assert.equal(next.system, "daggerheart");
    assert.notEqual(next.id, first.id, "Discarded draft IDs must not be reused");
    const create = {
      kind: "create", id: next.id, revision: next.revision,
      title: "The Lantern Vault", character: createdCharacter,
      sheet: createdSheet, world: createdWorld, artStyle: "Ink wash", artEnabled: false,
    };
    for (const command of [{ ...create, id: first.id, revision: first.revision }, { ...create, revision: next.revision + 1 }]) {
      const response = await post("/library", command);
      assertRejected(response);
      libraryError.parse(JSON.parse(response.body));
    }
    assert.deepEqual(readIndex(await get("/library")).draft, next);
    assert.deepEqual(readIndex(await get("/library")).adventures.map(({ id }) => id), [seedID]);

    // Both fields meet the 16,000-character command limit. Their UTF-8 bytes
    // cannot fit in the GM context, which must include the world and roster.
    const repeated = (label: string) => label + "雪".repeat(16_000 - label.length);
    const sheetSecret = "CATALOG_PRIVATE_OVERBUDGET_SHEET";
    const worldSecret = "CATALOG_PRIVATE_OVERBUDGET_WORLD";
    const overBudget = LibraryCommandSchema.parse({
      ...create, sheet: repeated(sheetSecret), world: repeated(worldSecret),
    });
    const beforeBudgetCheck = readIndex(await get("/library"));
    const rejected = await post("/library", overBudget);
    assertRejected(rejected);
    assertPrivate(rejected, [sheetSecret, worldSecret]);
    libraryError.parse(JSON.parse(rejected.body));
    const afterBudgetCheck = readIndex(await get("/library"));
    assert.deepEqual(afterBudgetCheck.draft, next, "Rejecting overbudget content must not consume the draft");
    assert.deepEqual(afterBudgetCheck.adventures, beforeBudgetCheck.adventures, "No unplayable save may be published");

    const liveSeed = await open(seedID);
    const createResponse = await post("/library", create);
    assertPrivate(createResponse);
    const saved = json(createResponse, adventure);
    assert.notEqual(saved.id, seedID);
    assert.equal(saved.title, create.title);
    assert.equal(saved.character, create.character);
    assert.equal(saved.system, next.system);
    assert.equal(saved.artStyle, create.artStyle);
    assert.deepEqual(saved.art, { enabled: false, status: "off", version: null });
    const afterCreate = readIndex(await get("/library"));
    assert.equal(afterCreate.draft, null);
    assert.deepEqual(afterCreate.adventures.map(({ id }) => id).sort(), [seedID, saved.id].sort());

    const liveCreated = await open(saved.id);
    assert.notEqual(liveCreated.selection, liveSeed.selection);
    const missing = await post("/library", { kind: "open", id: "not-in-catalog" });
    assertRejected(missing);
    libraryError.parse(JSON.parse(missing.body));
    const created = snapshot(await get(playerPath("snapshot", liveCreated)), saved.character, []);
    assert.equal(created.character.sheet, createdSheet, "The bound human must receive their own sheet");
    for (const path of [
      "/player/snapshot",
      `/player/snapshot?adventure=${saved.id}`,
      playerPath("snapshot", liveSeed),
      playerPath("snapshot", liveCreated, { adventure: seedID }),
      "/player/events?after=0",
      playerPath("events", liveSeed, { after: "0" }),
    ]) assertRejected(await get(path));
    for (const path of [
      "/player/commands",
      playerPath("commands", liveSeed),
      playerPath("commands", liveCreated, { adventure: seedID }),
    ]) assertRejected(await post(path, remember(created.sceneRevision, rejectedNote)));

    const createdCommand = remember(created.sceneRevision, createdNote);
    assert.equal(json(await post(playerPath("commands", liveCreated), createdCommand), PlayerReceiptSchema, 202).key,
      createdCommand.key);
    snapshot(await get(playerPath("snapshot", liveCreated)), saved.character, [createdNote]);
    assert.equal((await get(playerPath("events", liveCreated, { after: "0" }))).status, 200);
    const back = await open(seedID);
    assert.notEqual(back.selection, liveSeed.selection, "Reopening must not revive a stale link");
    assertRejected(await get(playerPath("snapshot", liveSeed)));
    const returned = await get(playerPath("snapshot", back));
    snapshot(returned, seedCharacter, [seedNote]);
    assert.ok(!returned.body.includes(createdSheet));

    await stop();
    const restored = await launch();
    assert.equal(restored.draft, null);
    assert.deepEqual(restored.adventures.map(({ id }) => id).sort(), [seedID, saved.id].sort());
    assertRejected(await get(playerPath("snapshot", back)));
    const restoredCreated = await open(saved.id);
    const restoredSnapshot = await get(playerPath("snapshot", restoredCreated));
    assert.equal(snapshot(restoredSnapshot, saved.character, [createdNote]).character.sheet, createdSheet);
    const restoredSeed = await open(seedID);
    snapshot(await get(playerPath("snapshot", restoredSeed)), seedCharacter, [seedNote]);
  });
}, 60_000);
