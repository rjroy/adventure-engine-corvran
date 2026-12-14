import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const blocked = ["UNRELATED_SECRET", "CORVRAN_PROVIDER_API_KEY", "CORVRAN_TEST_PROVIDER"];
const preserved = ["HOME", "XDG_STATE_HOME", "PATH"];

function parseProcStat(stat) {
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return { state: fields[0], session: Number(fields[3]), startTime: fields[19] };
}

async function prepareSandbox(tmp) {
  const checkout = join(tmp, "checkout");
  const copy = async (path) => {
    const target = join(checkout, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repo, path), target);
  };
  // Copy the real entry point and helpers so Play resolves only test-owned packages.
  for (const path of [
    "play", "scripts/table-play.mjs", "scripts/table-common.mjs", "scripts/table-profile.mjs",
    "packages/backend/examples/library.json",
  ]) await copy(path);

  const web = join(checkout, "packages/web");
  const next = join(web, "node_modules/next/dist/bin/next");
  const bin = join(tmp, "bin");
  const home = join(tmp, "home");
  const state = join(tmp, "state");
  await Promise.all([dirname(next), join(web, ".next"), bin, home, state].map((path) =>
    mkdir(path, { recursive: true, mode: 0o700 })));
  await symlink(process.execPath, join(bin, "node"));

  const capture = join(bin, "capture.cjs");
  await writeFile(capture, `
    const { existsSync, lstatSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
    const { createServer } = require("node:http");
    const { dirname, join } = require("node:path");
    ${parseProcStat}
    function record(role) {
      const values = Object.fromEntries(${JSON.stringify([...blocked, ...preserved, "TABLE_CONFIG_PATH", "TABLE_LIBRARY_ROOT"])}
        .map((name) => [name, process.env[name]]));
      const root = ${JSON.stringify(tmp)};
      const file = join(root, role + ".json");
      const socketPath = process.env.TABLE_SOCKET_PATH;
      const { startTime } = parseProcStat(readFileSync("/proc/self/stat", "utf8"));
      const record = { values, pid: process.pid, startTime, socketPath };
      if (socketPath && role !== "probe") {
        const { dev, ino } = lstatSync(dirname(socketPath));
        record.socketDirectory = { dev, ino };
      }
      writeFileSync(file + ".tmp", JSON.stringify(record), { mode: 0o600 });
      renameSync(file + ".tmp", file);
      if (role === "probe") return;
      // A test-owned marker stops only these stubs if their supervisor dies.
      setInterval(() => {
        if (existsSync(join(root, "stop-stubs"))) process.exit(0);
      }, 25);
      setTimeout(() => process.exit(1), 25_000);
      const server = createServer((req, res) => {
        const paths = role === "daemon" ? ["/library"] : ["/", "/api/library"];
        const catalog = JSON.stringify({ adventures: [], systems: [], legacy: [], draft: null });
        res.writeHead(paths.includes(req.url) ? 200 : 404, { "Content-Type": "application/json" }).end(catalog);
      });
      if (role === "daemon") server.listen(socketPath);
      else server.listen(Number(new URL(process.env.TABLE_BROWSER_ORIGIN).port), "127.0.0.1");
    }
    module.exports = record;
    if (require.main === module) record(process.argv[2]);
  `);
  await writeFile(join(bin, "bun"), [
    "#!/bin/sh",
    'if [ "${1:-}" = "--version" ]; then exec node "$(dirname -- "$0")/capture.cjs" probe; fi',
    'exec node "$(dirname -- "$0")/capture.cjs" daemon',
    "",
  ].join("\n"), { mode: 0o700 });
  await writeFile(next, `require(${JSON.stringify(capture)})("web");\n`);
  await writeFile(join(web, ".next/BUILD_ID"), "test-stub\n");

  return {
    checkout,
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      XDG_CONFIG_HOME: join(tmp, "config"),
      XDG_DATA_HOME: join(tmp, "data"),
      XDG_CACHE_HOME: join(tmp, "cache"),
      XDG_STATE_HOME: state,
      XDG_RUNTIME_DIR: tmp,
      TMPDIR: tmp,
      TABLE_NO_BROWSER: "1",
      CORVRAN_TEST_FIXTURE: "1",
      ...Object.fromEntries(blocked.map((name) => [name, `test-canary-${name}`])),
    },
  };
}

async function poll(probe, timeout = 10_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(25);
  }
}

async function capture(tmp, role) {
  try {
    return JSON.parse(await readFile(join(tmp, `${role}.json`), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function currentProcess({ pid, startTime }) {
  assert.ok(Number.isInteger(pid) && pid > 1 && /^\d+$/.test(startTime), "Invalid fixture process identity");
  try {
    const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"));
    if (stat.startTime === startTime) return stat;
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  }
}

async function closesWithin(closed, ms) {
  const timeout = new AbortController();
  try {
    return await Promise.race([closed, sleep(ms, undefined, { signal: timeout.signal })]);
  } finally {
    timeout.abort();
  }
}

async function removeOwnedSocketDirectory({ socketPath, socketDirectory }) {
  if (!socketPath || !socketDirectory) return;
  const dir = dirname(socketPath);
  assert.match(dir, /^\/tmp\/corvran-table-[a-zA-Z0-9]{6}$/);
  assert.equal(basename(socketPath), "player.sock");
  const info = await lstat(dir).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  assert.ok(info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0 &&
    info.dev === socketDirectory.dev && info.ino === socketDirectory.ino && await realpath(dir) === dir,
  "Refusing to remove a socket directory not owned by this fixture");
  await rm(dir, { recursive: true, force: true });
}

async function withPlay(run) {
  const tmp = await mkdtemp("/tmp/opencode/table-env-");
  try {
    const { checkout, env } = await prepareSandbox(tmp);
    const child = spawn("./play", [], { cwd: checkout, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let spawnError;
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    child.once("error", (error) => { spawnError = error; });
    const closed = new Promise((resolve) => child.once("close", (code, signal) => resolve({ code, signal })));
    try {
      const records = await poll(async () => {
        if (spawnError) throw spawnError;
        assert.ok(child.exitCode === null && child.signalCode === null, `./play exited early:\n${output}`);
        if (!output.includes("The Table is ready:")) return;
        const data = await Promise.all(["probe", "daemon", "web"].map((role) => capture(tmp, role)));
        if (data.every(Boolean)) return data;
      });
      assert.ok(records, `./play did not become ready and record all three children:\n${output}`);
      await run({ child, closed, env, records });
    } finally {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        if (!(await closesWithin(closed, 7_000))) {
          child.kill("SIGKILL");
          assert.ok(await closesWithin(closed, 2_000), "Could not stop the test's ./play process");
        }
      } finally {
        await writeFile(join(tmp, "stop-stubs"), "", { mode: 0o600 });
        const owned = (await Promise.all(["daemon", "web"].map((role) => capture(tmp, role)))).filter(Boolean);
        const stopped = await poll(async () => {
          const processes = await Promise.all(owned.map(currentProcess));
          if (processes.every((stat) => !stat || stat.state === "Z")) return true;
        }, 2_000);
        assert.ok(stopped, "Some test stubs did not stop during cleanup");
        if (owned[0]) await removeOwnedSocketDirectory(owned[0]);
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await assert.rejects(lstat(tmp), { code: "ENOENT" });
  }
}

test("./play strips ambient secrets from the Bun probe, daemon, and web environments", async () => {
  await withPlay(async ({ env, records }) => {
    const roles = ["Bun prerequisite probe", "daemon", "web"];
    const leaks = records.flatMap(({ values }, i) =>
      blocked.filter((name) => Object.hasOwn(values, name)).map((name) => `${roles[i]}: ${name}`));
    assert.deepEqual(leaks, [], "Child processes must not inherit the secret variables");
    for (const name of preserved) assert.equal(records[1].values[name], env[name], `Daemon must receive ${name}`);
    const daemon = records[1].values;
    assert.ok(daemon.TABLE_CONFIG_PATH, "Daemon must receive the selected config");
    assert.equal(daemon.TABLE_LIBRARY_ROOT, dirname(daemon.TABLE_CONFIG_PATH));
  });
});

test("./play removes its detached children and socket directory on SIGHUP", async () => {
  await withPlay(async ({ child, closed, records: [, daemon, web] }) => {
    assert.notEqual(daemon.pid, web.pid, "The daemon and web server must be separate processes");
    for (const stub of [daemon, web]) {
      assert.notEqual(stub.pid, child.pid);
      assert.equal((await currentProcess(stub))?.session, stub.pid, `PID ${stub.pid} is not a live detached child`);
    }
    assert.equal(daemon.socketPath, web.socketPath);
    assert.ok((await lstat(daemon.socketPath)).isSocket());
    assert.ok(child.kill("SIGHUP"), "Could not signal the test's ./play process");
    assert.ok(await closesWithin(closed, 7_000), "./play did not exit on SIGHUP");

    const leftovers = [];
    for (const stub of [daemon, web]) {
      if (await currentProcess(stub)) leftovers.push(`PID ${stub.pid}`);
    }
    const socketDir = dirname(daemon.socketPath);
    if (existsSync(socketDir)) leftovers.push(socketDir);
    assert.deepEqual(leftovers, [], "./play left detached processes or socket storage after SIGHUP");
  });
});
