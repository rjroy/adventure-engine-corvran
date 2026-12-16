import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "bun:test";
import {
  LibraryAdventureSchema, LibraryCommandSchema, LibraryDraftSchema, LibraryIndexSchema, LibraryOpenSchema,
  PlayerReceiptSchema, PlayerSnapshotSchema, type LibraryOpen, type PlayerCommand,
} from "@corvran/shared";
import { z } from "zod";

const repo = join(import.meta.dir, "../../../..");
const entry = join(repo, "packages/backend/src/table-daemon.ts");
const origin = "http://127.0.0.1:3000";
const authority = new URL(origin).host;
const seedID = "catalog-seed";
const seedCharacter = "Seed Keeper";
const seedWorld = "CATALOG_PRIVATE_SEED_WORLD";
const seedAgentSheet = "CATALOG_PRIVATE_SEED_AGENT_SHEET";
const createdCharacter = "Lantern Warden";
const createdWorld = "CATALOG_PRIVATE_CREATED_WORLD";
const createdSheet = "CATALOG_PRIVATE_CREATED_HUMAN_SHEET";
const seedNote = "CATALOG_PRIVATE_SEED_JOURNAL";
const createdNote = "CATALOG_PRIVATE_CREATED_JOURNAL";
const rejectedNote = "CATALOG_REJECTED_COMMAND";
const privateText = [
  seedWorld, seedAgentSheet, "hidden-agent", createdWorld, createdSheet, seedNote, createdNote, rejectedNote,
];
const libraryError = z.object({ error: z.string().min(1) }).strict();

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

function socketRequest(socketPath: string, path: string, command?: object): Promise<SocketResponse> {
  const body = command === undefined ? undefined : JSON.stringify(command);
  return new Promise((resolve, reject) => {
    const outgoing = request({
      socketPath, path, agent: false, method: body === undefined ? "GET" : "POST",
      headers: {
        Host: authority,
        Origin: origin,
        ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
      },
      signal: AbortSignal.timeout(3_000),
    }, (response) => {
      const status = response.statusCode;
      if (response.headers["content-type"]?.startsWith("text/event-stream")) {
        // Capture the status without waiting for a live stream to close.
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

function readIndex(response: SocketResponse) {
  // Check the wire keys independently of the shared parser.
  assert.equal(response.status, 200, response.body);
  const value: unknown = JSON.parse(response.body);
  assert.ok(value && typeof value === "object");
  assert.deepEqual(Object.keys(value).sort(), ["adventures", "draft", "systems"]);
  const index = LibraryIndexSchema.parse(value);
  if (index.draft === null) assertPrivate(response);
  return index;
}

async function withCatalog(run: (fixture: {
  root: string;
  profile: string;
  launch: () => Promise<z.infer<typeof LibraryIndexSchema>>;
  stop: () => Promise<void>;
  get: (path: string) => Promise<SocketResponse>;
  post: (path: string, command: object) => Promise<SocketResponse>;
}) => Promise<void>, profileAdventureID = seedID, mode: "fixture" | "native" = "fixture") {
  const root = await mkdtemp(join(tmpdir(), "aec-cat-"));
  const daemons: Daemon[] = [];
  try {
    const home = join(root, "home");
    const runtime = join(root, "runtime");
    const profile = join(root, "profile");
    const config = join(profile, "library.json");
    const socket = join(runtime, "player.sock");
    await Promise.all([home, runtime, join(profile, "library-data")]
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
      root, profile,
      async launch() {
        const daemon = spawnDaemon({
          HOME: home,
          XDG_CONFIG_HOME: join(root, "config"),
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_STATE_HOME: join(root, "state"),
          XDG_RUNTIME_DIR: runtime,
          TMPDIR: root,
          ...(mode === "fixture" ? { CORVRAN_TEST_FIXTURE: "1" } : {}),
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
      post: (path, command) => socketRequest(socket, path, command),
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

function playerPath(route: string, selection: LibraryOpen, params: Record<string, string> = {}) {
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
  assertPrivate(response, [], character === createdCharacter ? [...memory, createdSheet] : memory);
  assertPrivate({ ...response, body: JSON.stringify(value.transcript) });
  return value;
}

test.skipIf(process.platform !== "linux")("catalog lists the existing save and bundled systems without private details", async () => {
  await withCatalog(async ({ launch, root, get, post }) => {
    const initial = await launch();
    assert.deepEqual(initial.adventures.map(({ id, character, system }) => ({ id, character, system })), [
      { id: seedID, character: seedCharacter, system: "freeform" },
    ]);
    assert.equal(initial.draft, null);
    const systems = initial.systems.map(({ id }) => id);
    for (const system of ["apocrypha", "d20", "daggerheart"]) assert.ok(systems.includes(system), `Missing system: ${system}`);
    assert.equal(new Set(systems).size, systems.length, "System IDs must be unique");
    assertPrivate(await get("/library"), [root]);
    const invalidOpen = await post("/library", { kind: "open", id: seedID, extra: true });
    json(invalidOpen, libraryError, 400);
    assertRejected(await get("/player/snapshot"));
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("catalog opens an existing adventure whose ID contains an underscore", async () => {
  const profileID = "my_campaign";
  await withCatalog(async ({ launch, stop, get, post }) => {
    const initial = await launch();
    assert.deepEqual(initial.adventures.map(({ id }) => id), [profileID]);
    const openProfile = async () => {
      const selection = json(await post("/library", { kind: "open", id: profileID }), LibraryOpenSchema);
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

test.skipIf(process.platform !== "linux")("BTR-01: the native catalog saves ordinary opening context without a selected model", async () => {
  await withCatalog(async ({ launch, post, profile }) => {
    const { systems } = await launch();
    assert.ok(systems.some(({ id }) => id === "apocrypha"), "include the bundled Apocrypha system");
    const sheet = `${createdSheet} ${"Courier equipment. ".repeat(150)}`.slice(0, 2_500);
    const world = `${createdWorld} ${"Lantern district. ".repeat(150)}`.slice(0, 2_500);
    for (const { id: system } of systems) {
      const draft = json(await post("/library", { kind: "begin", system }), LibraryDraftSchema);
      const response = await post("/library", {
        kind: "create", id: draft.id, revision: draft.revision,
        title: `Lantern Vault (${system})`, character: createdCharacter,
        sheet, world, artStyle: "Ink wash", artEnabled: false,
      });
      assert.equal(response.status, 200, `${system} must accept 2,500 characters each of sheet and world without a selected model`);
      assertPrivate(response);
      const save = json(response, LibraryAdventureSchema);
      assert.equal(save.system, system);
      const scenario = JSON.parse(await readFile(join(profile, "saves", save.id, "scenario.json"), "utf8"));
      assert.deepEqual(scenario, { sheet, world });
    }
  }, seedID, "native");
}, 45_000);

test.skipIf(process.platform !== "linux")("catalog resumes and discards drafts, then isolates created saves and player selections across restart", async () => {
  await withCatalog(async ({ launch, stop, get, post, profile }) => {
    await launch();
    const open = async (id: string) => {
      const response = await post("/library", { kind: "open", id });
      assertPrivate(response);
      const selection = json(response, LibraryOpenSchema);
      assert.equal(selection.adventure.id, id);
      return selection;
    };
    const start = await open(seedID);
    const seed = snapshot(await get(playerPath("snapshot", start)), seedCharacter, []);
    const seedCommand = remember(seed.sceneRevision, seedNote);
    const seedReceipt = await post(playerPath("commands", start), seedCommand);
    assertPrivate(seedReceipt);
    assert.equal(json(seedReceipt, PlayerReceiptSchema, 202).key, seedCommand.key);

    const first = json(await post("/library", { kind: "begin", system: "d20" }), LibraryDraftSchema);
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

    const next = json(await post("/library", { kind: "begin", system: "daggerheart" }), LibraryDraftSchema);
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
    const saved = json(createResponse, LibraryAdventureSchema);
    assert.notEqual(saved.id, seedID);
    assert.equal(saved.title, create.title);
    assert.equal(saved.character, create.character);
    assert.equal(saved.system, next.system);
    assert.equal(saved.artStyle, create.artStyle);
    assert.deepEqual(saved.art, { enabled: false, status: "off", version: null });
    const scenario = JSON.parse(await readFile(join(profile, "saves", saved.id, "scenario.json"), "utf8"));
    assert.deepEqual(scenario, { sheet: createdSheet, world: createdWorld });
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
    snapshot(await get(playerPath("snapshot", back)), seedCharacter, [seedNote]);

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
