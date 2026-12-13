import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "bun:test";
import { PlayerErrorSchema, PlayerReceiptSchema, PlayerSnapshotSchema } from "@corvran/shared";

const tableEntry = join(import.meta.dir, "../../src/table-daemon.ts");
const browserOrigin = "http://127.0.0.1:3000";
const authority = "localhost:4312";
const snapshotPath = "/player/snapshot";
const startupMs = 8_000;
const privateWorld = "LAUNCHER_PRIVATE_WORLD_CANARY";
const privateSheet = "LAUNCHER_PRIVATE_SHEET_CANARY";
const tableConfig = {
  system: "freeform",
  world: privateWorld,
  participants: [
    { id: "gm", name: "GM", role: "gm", controller: "agent" },
    { id: "kael", name: "Kael", role: "character", controller: "human" },
    { id: "hidden-caldris", name: "Caldris", role: "character", controller: "agent", sheet: privateSheet },
  ],
};

function spawnDaemon(cwd: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", tableEntry], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const logs = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    .then((output) => output.filter(Boolean).join("\n"));
  return {
    child,
    logs,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
    },
  };
}

type Daemon = ReturnType<typeof spawnDaemon>;

function isolatedHomes(cwd: string) {
  return {
    HOME: cwd,
    XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_DATA_HOME: join(cwd, "data"),
    XDG_CACHE_HOME: join(cwd, "cache"),
    XDG_STATE_HOME: join(cwd, "state"),
    TMPDIR: cwd,
  };
}

async function withLauncher(run: (fixture: {
  tableSocket: string;
  legacySocket: string;
  launchOffline: () => Promise<Daemon>;
  prepareStartupFixture: () => Promise<() => Daemon>;
}) => Promise<void>) {
  const tmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
  const root = await mkdtemp(join(tmp, "corvran-launch-"));
  const tableSocket = join(root, "table.sock");
  const legacySocket = join(root, "legacy.sock");
  const daemons: Daemon[] = [];
  function spawn(cwd: string, env: Record<string, string>) {
    const daemon = spawnDaemon(cwd, env);
    daemons.push(daemon);
    return daemon;
  }
  try {
    await run({
      tableSocket,
      legacySocket,
      async launchOffline() {
        const cwd = join(root, `offline-${daemons.length}`);
        const config = join(cwd, "table.json");
        await mkdir(cwd, { mode: 0o700 });
        await writeFile(config, JSON.stringify(tableConfig), { mode: 0o600 });
        return spawn(cwd, {
          ...isolatedHomes(cwd),
          CORVRAN_HOME: join(cwd, "corvran"),
          DAEMON_SOCKET: legacySocket,
          TABLE_SOCKET_PATH: tableSocket,
          TABLE_BROWSER_ORIGIN: browserOrigin,
          TABLE_PLAYER_AUTHORITY: authority,
          TABLE_CONFIG_PATH: config,
          TABLE_OFFLINE: "1",
        });
      },
      async prepareStartupFixture() {
        const cwd = join(root, "startup");
        const homes = isolatedHomes(cwd);
        const adventureRoot = join(homes.XDG_DATA_HOME, "adventure");
        const config = join(cwd, "table.json");
        const runtime = join(cwd, "runtime");
        await mkdir(adventureRoot, { recursive: true, mode: 0o700 });
        await mkdir(runtime, { mode: 0o700 });
        await writeFile(config, JSON.stringify({
          ...tableConfig,
          adventureID: "startup-fixture",
          adventureRoot,
        }), { mode: 0o600 });
        return () => spawn(cwd, {
          ...homes,
          XDG_RUNTIME_DIR: runtime,
          CORVRAN_TEST_FIXTURE: "1",
          TABLE_SOCKET_PATH: tableSocket,
          TABLE_BROWSER_ORIGIN: browserOrigin,
          TABLE_CONFIG_PATH: config,
        });
      },
    });
  } finally {
    await Promise.all(daemons.reverse().map((daemon) => daemon.stop()));
    await rm(root, { recursive: true, force: true });
  }
}

interface SocketResponse {
  status: number | undefined;
  cacheControl: string | undefined;
  body: string;
}

function socketRequest(
  socketPath: string, path: string, headers: Record<string, string>, body?: string,
): Promise<SocketResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      socketPath, path, agent: false, method: body === undefined ? "GET" : "POST",
      headers: { Host: authority, Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(1_500),
    }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.once("error", reject);
      response.once("end", () => resolve({
        status: response.statusCode, cacheControl: response.headers["cache-control"], body,
      }));
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

function get(socketPath: string, path: string, headers: Record<string, string> = {}): Promise<SocketResponse> {
  return socketRequest(socketPath, path, headers);
}

async function waitForHttp(
  daemon: Daemon, socket: string, path: string, headers?: Record<string, string>,
): Promise<SocketResponse> {
  const deadline = performance.now() + startupMs;
  while (performance.now() < deadline) {
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) {
      throw new Error(`Daemon exited before serving ${path}: ${await daemon.logs}`);
    }
    try {
      // Return the first HTTP response so assertion failures show the actual status.
      return await get(socket, path, headers);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error)
        || (error.code !== "ENOENT" && error.code !== "ECONNREFUSED")) throw error;
    }
    await Bun.sleep(25);
  }
  throw new Error(`Daemon did not serve ${path} on ${socket} within ${startupMs}ms`);
}

function expectSnapshot(response: SocketResponse) {
  assert.equal(response.status, 200, `Expected a human snapshot, got ${response.status}: ${response.body}`);
  assert.equal(response.cacheControl, "no-store");
  const snapshot = PlayerSnapshotSchema.parse(JSON.parse(response.body));
  assert.deepEqual(snapshot.character, { id: "kael", name: "Kael" });
  assert.equal(snapshot.floor, "human");
  assert.equal(snapshot.pending, false);
  for (const secret of [privateWorld, privateSheet, "hidden-caldris"]) {
    assert.ok(!response.body.includes(secret), `Snapshot leaked ${secret}`);
  }
  return snapshot;
}

function expectPlayerError(response: SocketResponse, status: number, code: "forbidden" | "not_found") {
  assert.equal(response.status, status);
  assert.equal(PlayerErrorSchema.parse(JSON.parse(response.body)).error.code, code);
}

const exitTimeout = Symbol("exit timeout");

async function waitForExit(daemon: Daemon) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    daemon.child.exited,
    new Promise<typeof exitTimeout>((resolve) => { timer = setTimeout(() => resolve(exitTimeout), startupMs); }),
  ]).finally(() => clearTimeout(timer));
}

test.skipIf(process.platform !== "linux")("launches a protected Table socket without disturbing a neighboring socket", async () => {
  await withLauncher(async ({ tableSocket, legacySocket, launchOffline }) => {
    const neighbor = Bun.serve({
      unix: legacySocket,
      development: false,
      fetch: (request) => new URL(request.url).pathname === "/health"
        ? new Response("neighbor ready")
        : new Response(null, { status: 404 }),
    });
    try {
      const health = await get(legacySocket, "/health");
      assert.equal(health.status, 200);
      assert.equal(health.body, "neighbor ready");
      const neighborNode = await lstat(legacySocket, { bigint: true });

      const table = await launchOffline();
      expectSnapshot(await waitForHttp(table, tableSocket, snapshotPath));
      const socketNode = await lstat(tableSocket, { bigint: true });
      assert.ok(socketNode.isSocket(), "Table endpoint is not a Unix socket");
      const uid = process.getuid?.();
      assert.ok(uid !== undefined, "Expected a Unix user ID on Linux");
      assert.equal(socketNode.uid, BigInt(uid), "Table socket is not owned by the launcher user");
      assert.equal(socketNode.mode & 0o077n, 0n, "Table socket permits group or other access");

      expectSnapshot(await get(tableSocket, snapshotPath, { Origin: browserOrigin }));
      expectPlayerError(await get(tableSocket, snapshotPath, { Host: "unexpected.invalid" }), 403, "forbidden");
      expectPlayerError(await get(tableSocket, snapshotPath, { Origin: "http://unexpected.invalid" }), 403, "forbidden");
      expectPlayerError(await get(tableSocket, "/health"), 404, "not_found");
      assert.equal((await get(legacySocket, snapshotPath)).status, 404);
      assert.deepEqual(await get(legacySocket, "/health"), health);
      assert.equal((await lstat(legacySocket, { bigint: true })).ino, neighborNode.ino, "Table replaced the neighboring socket");
    } finally {
      await neighbor.stop(true);
    }
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("a second launch cannot steal a live Table socket", async () => {
  await withLauncher(async ({ tableSocket, launchOffline }) => {
    const owner = await launchOffline();
    const before = await waitForHttp(owner, tableSocket, snapshotPath);
    const socketNode = await lstat(tableSocket, { bigint: true });

    // Use a different home and config so a game/storage lock cannot substitute for socket ownership.
    const contender = await launchOffline();
    const exit = await waitForExit(contender);

    assert.equal((await lstat(tableSocket, { bigint: true })).ino, socketNode.ino, "Second launch replaced the socket");
    assert.notEqual(exit, exitTimeout, "Second launch did not reject the live socket");
    assert.notEqual(exit, 0, `Second launch reported success:\n${await contender.logs}`);
    assert.equal(contender.child.signalCode, null, "Second launch crashed instead of rejecting the live socket");
    assert.equal(owner.child.exitCode, null, "Socket owner exited during the second launch");
    assert.deepEqual(expectSnapshot(await get(tableSocket, snapshotPath)), expectSnapshot(before));
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("restores a startup fixture's private journal without a provider", async () => {
  await withLauncher(async ({ tableSocket, prepareStartupFixture }) => {
    const launch = await prepareStartupFixture();
    const headers = { Host: new URL(browserOrigin).host, Origin: browserOrigin };
    const first = launch();
    const before = expectSnapshot(await waitForHttp(first, tableSocket, snapshotPath, headers));
    assert.deepEqual(before.memory, []);

    const key = crypto.randomUUID();
    const text = `Private startup fixture note ${key}`;
    const body = JSON.stringify({ key, expectedRevision: before.sceneRevision, intent: { kind: "remember", text } });
    const receipt = await socketRequest(tableSocket, "/player/commands", {
      ...headers,
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
    }, body);
    assert.equal(receipt.status, 202, receipt.body);
    assert.equal(PlayerReceiptSchema.parse(JSON.parse(receipt.body)).key, key);
    assert.deepEqual(expectSnapshot(await get(tableSocket, snapshotPath, headers)).memory, [text]);

    first.child.kill("SIGINT");
    const exit = await waitForExit(first);
    assert.notEqual(exit, exitTimeout, "The startup fixture did not shut down after SIGINT");
    assert.equal(exit, 0, await first.logs);

    const restarted = launch();
    const after = expectSnapshot(await waitForHttp(restarted, tableSocket, snapshotPath, headers));
    assert.deepEqual(after.memory, [text], "The private note must survive restarting the startup fixture");
    assert.ok(!JSON.stringify(after.transcript).includes(text), "The restored note must stay out of the transcript");
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("reclaims the stale Table socket after SIGKILL", async () => {
  await withLauncher(async ({ tableSocket, launchOffline }) => {
    const owner = await launchOffline();
    const before = expectSnapshot(await waitForHttp(owner, tableSocket, snapshotPath));
    const socketNode = await lstat(tableSocket, { bigint: true });

    await owner.stop();
    assert.equal(owner.child.signalCode, "SIGKILL");
    const stale = await lstat(tableSocket, { bigint: true });
    assert.ok(stale.isSocket(), "The crashed owner must leave a socket to reclaim");
    assert.equal(stale.ino, socketNode.ino);
    await assert.rejects(get(tableSocket, snapshotPath), { code: "ECONNREFUSED" });

    const restarted = await launchOffline();
    assert.deepEqual(expectSnapshot(await waitForHttp(restarted, tableSocket, snapshotPath)), before);
    const rebound = await lstat(tableSocket, { bigint: true });
    assert.ok(rebound.isSocket());
    assert.equal(rebound.mode & 0o077n, 0n, "Reclaimed socket permits group or other access");
  });
}, 30_000);
