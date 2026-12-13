import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "bun:test";
import { PlayerErrorSchema, PlayerSnapshotSchema } from "@corvran/shared";

const sources = join(import.meta.dir, "../../src");
const tableEntry = join(sources, "table-daemon.ts");
const legacyEntry = join(sources, "index.ts");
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

function spawnDaemon(entry: string, cwd: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", entry], {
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

async function withLauncher(run: (fixture: {
  tableSocket: string;
  legacySocket: string;
  launch: (kind: "table" | "legacy") => Promise<Daemon>;
}) => Promise<void>) {
  const tmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
  const root = await mkdtemp(join(tmp, "corvran-launch-"));
  const tableSocket = join(root, "table.sock");
  const legacySocket = join(root, "legacy.sock");
  const daemons: Daemon[] = [];
  try {
    await run({
      tableSocket,
      legacySocket,
      async launch(kind) {
        const cwd = join(root, `${kind}-${daemons.length}`);
        const config = join(cwd, "table.json");
        // The legacy entry scans ./plugins at startup; give it an empty directory.
        await mkdir(join(cwd, "plugins"), { recursive: true });
        await writeFile(config, JSON.stringify(tableConfig), { mode: 0o600 });
        const daemon = spawnDaemon(kind === "legacy" ? legacyEntry : tableEntry, cwd, {
          HOME: cwd,
          XDG_CONFIG_HOME: join(cwd, "config"),
          XDG_DATA_HOME: join(cwd, "data"),
          XDG_CACHE_HOME: join(cwd, "cache"),
          XDG_STATE_HOME: join(cwd, "state"),
          TMPDIR: cwd,
          CORVRAN_HOME: join(cwd, "corvran"),
          DAEMON_SOCKET: legacySocket,
          TABLE_SOCKET_PATH: tableSocket,
          TABLE_BROWSER_ORIGIN: browserOrigin,
          TABLE_PLAYER_AUTHORITY: authority,
          TABLE_CONFIG_PATH: config,
          TABLE_OFFLINE: "1",
        });
        daemons.push(daemon);
        return daemon;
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

function get(socketPath: string, path: string, headers: Record<string, string> = {}): Promise<SocketResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = request({
      socketPath, path, agent: false,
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
    outgoing.end();
  });
}

async function waitForHttp(daemon: Daemon, socket: string, path: string): Promise<SocketResponse> {
  const deadline = performance.now() + startupMs;
  while (performance.now() < deadline) {
    if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) {
      throw new Error(`Daemon exited before serving ${path}: ${await daemon.logs}`);
    }
    try {
      // Return the first HTTP response so assertion failures show the actual status.
      return await get(socket, path);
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

test.skipIf(process.platform !== "linux")("launches a protected Table socket separate from the legacy daemon", async () => {
  await withLauncher(async ({ tableSocket, legacySocket, launch }) => {
    const legacy = await launch("legacy");
    assert.equal((await waitForHttp(legacy, legacySocket, "/health")).status, 200);
    const legacyNode = await lstat(legacySocket, { bigint: true });

    const table = await launch("table");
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
    assert.equal((await get(legacySocket, "/health")).status, 200);
    assert.equal((await lstat(legacySocket, { bigint: true })).ino, legacyNode.ino, "Table replaced the legacy socket");
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("a second launch cannot steal a live Table socket", async () => {
  await withLauncher(async ({ tableSocket, launch }) => {
    const owner = await launch("table");
    const before = await waitForHttp(owner, tableSocket, snapshotPath);
    const socketNode = await lstat(tableSocket, { bigint: true });

    // Use a different home and config so a game/storage lock cannot substitute for socket ownership.
    const contender = await launch("table");
    const timeout = Symbol("timeout");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exit = await Promise.race([
      contender.child.exited,
      new Promise<typeof timeout>((resolve) => { timer = setTimeout(() => resolve(timeout), startupMs); }),
    ]).finally(() => clearTimeout(timer));

    assert.equal((await lstat(tableSocket, { bigint: true })).ino, socketNode.ino, "Second launch replaced the socket");
    assert.notEqual(exit, timeout, "Second launch did not reject the live socket");
    assert.notEqual(exit, 0, `Second launch reported success:\n${await contender.logs}`);
    assert.equal(contender.child.signalCode, null, "Second launch crashed instead of rejecting the live socket");
    assert.equal(owner.child.exitCode, null, "Socket owner exited during the second launch");
    assert.deepEqual(expectSnapshot(await get(tableSocket, snapshotPath)), expectSnapshot(before));
  });
}, 30_000);

test.skipIf(process.platform !== "linux")("reclaims the stale Table socket after SIGKILL", async () => {
  await withLauncher(async ({ tableSocket, launch }) => {
    const owner = await launch("table");
    const before = expectSnapshot(await waitForHttp(owner, tableSocket, snapshotPath));
    const socketNode = await lstat(tableSocket, { bigint: true });

    await owner.stop();
    assert.equal(owner.child.signalCode, "SIGKILL");
    const stale = await lstat(tableSocket, { bigint: true });
    assert.ok(stale.isSocket(), "The crashed owner must leave a socket to reclaim");
    assert.equal(stale.ino, socketNode.ino);
    await assert.rejects(get(tableSocket, snapshotPath), { code: "ECONNREFUSED" });

    const restarted = await launch("table");
    assert.deepEqual(expectSnapshot(await waitForHttp(restarted, tableSocket, snapshotPath)), before);
    const rebound = await lstat(tableSocket, { bigint: true });
    assert.ok(rebound.isSocket());
    assert.equal(rebound.mode & 0o077n, 0n, "Reclaimed socket permits group or other access");
  });
}, 30_000);
