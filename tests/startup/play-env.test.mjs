import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const blocked = ["UNRELATED_SECRET", "CORVRAN_PROVIDER_API_KEY", "CORVRAN_TEST_PROVIDER"];
const preserved = ["HOME", "XDG_STATE_HOME", "PATH"];
const publicOrigin = "https://table.example.ts.net:3030";
const serviceEnv = (port) => ({
  TABLE_PORT: String(port),
  TABLE_PUBLIC_ORIGIN: publicOrigin,
  TABLE_NO_BROWSER: undefined,
});

function parseProcStat(stat) {
  const fields = stat.slice(stat.lastIndexOf(") ") + 2).split(" ");
  return { state: fields[0], session: Number(fields[3]), startTime: fields[19] };
}

async function prepareSandbox(tmp, webStderr = []) {
  const checkout = join(tmp, "checkout");
  const copy = async (path) => {
    const target = join(checkout, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(repo, path), target);
  };
  // Copy the real entry point and helpers so Play resolves only test-owned packages.
  await cp(join(repo, "scripts"), join(checkout, "scripts"), { recursive: true });
  for (const path of ["play", "packages/backend/examples/library.json"]) await copy(path);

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
      const values = Object.fromEntries(${JSON.stringify([
        ...blocked, ...preserved, "TABLE_CONFIG_PATH", "TABLE_LIBRARY_ROOT",
        "TABLE_BROWSER_ORIGIN", "TABLE_PUBLIC_ORIGIN", "TABLE_PLAYER_AUTHORITY",
      ])}
        .map((name) => [name, process.env[name]]));
      const root = ${JSON.stringify(tmp)};
      const file = join(root, role + ".json");
      const socketPath = process.env.TABLE_SOCKET_PATH;
      const { startTime } = parseProcStat(readFileSync("/proc/self/stat", "utf8"));
      const record = { values, pid: process.pid, startTime, socketPath, args: process.argv.slice(2) };
      if (socketPath && role !== "probe") {
        const { dev, ino } = lstatSync(dirname(socketPath));
        record.socketDirectory = { dev, ino };
      }
      const saveRecord = () => {
        writeFileSync(file + ".tmp", JSON.stringify(record), { mode: 0o600 });
        renameSync(file + ".tmp", file);
      };
      saveRecord();
      if (role === "probe") return;
      // A test-owned marker stops only these stubs if their supervisor dies.
      setInterval(() => {
        if (existsSync(join(root, "stop-stubs"))) process.exit(0);
      }, 25);
      setTimeout(() => process.exit(1), 25_000);
      const server = createServer((req, res) => {
        const paths = role === "daemon" ? ["/library"] : ["/", "/api/library"];
        if (role === "daemon") {
          const authority = process.env.TABLE_PLAYER_AUTHORITY ?? new URL(process.env.TABLE_BROWSER_ORIGIN).host;
          if (req.headers.host !== authority) return res.writeHead(403).end();
        }
        const catalog = JSON.stringify({ adventures: [], systems: [], legacy: [], draft: null });
        res.writeHead(paths.includes(req.url) ? 200 : 404, { "Content-Type": "application/json" }).end(catalog);
      });
      if (role === "daemon") server.listen(socketPath);
      else {
        const option = (name) => record.args[record.args.indexOf(name) + 1];
        server.listen(Number(option("--port")), option("--hostname"), () => {
          const { address, port } = server.address();
          record.binding = { host: address, port };
          saveRecord();
        });
      }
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
  const browser = join(bin, "browser");
  await writeFile(browser, '#!/bin/sh\nprintf "%s\\n" "$1" > "$(dirname -- "$0")/../browser-url"\n', { mode: 0o700 });
  await writeFile(next, `
    for (const line of ${JSON.stringify(webStderr)}) console.error(line);
    require(${JSON.stringify(capture)})("web");
  `);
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
      BROWSER: browser,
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

async function withPlay(run, { overrides, expectedFailure = false, beforeSpawn, webStderr } = {}) {
  const tmp = await mkdtemp(join(tmpdir(), "table-env-"));
  try {
    const { checkout, env } = await prepareSandbox(tmp, webStderr);
    Object.assign(env, overrides);
    await beforeSpawn?.();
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
      if (expectedFailure) {
        const exit = await closesWithin(closed, 10_000);
        if (spawnError) throw spawnError;
        assert.ok(exit, `./play did not fail promptly:\n${output}`);
        assert.equal(exit.signal, null, output);
        assert.notEqual(exit.code, 0, output);
        assert.ok(!output.includes("The Table is ready:"), output);
        await run({ tmp, output });
        return;
      }
      const records = await poll(async () => {
        if (spawnError) throw spawnError;
        assert.ok(child.exitCode === null && child.signalCode === null, `./play exited early:\n${output}`);
        if (!output.includes("The Table is ready:")) return;
        const data = await Promise.all(["probe", "daemon", "web"].map((role) => capture(tmp, role)));
        if (data.every(Boolean)) return data;
      });
      assert.ok(records, `./play did not become ready and record all three children:\n${output}`);
      await run({ child, closed, env, output, readOutput: () => output, records, tmp });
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

test("./play relays only allowlisted import diagnostics from Next stderr", async () => {
  const event = {
    event: "library.import.proxy_failed", importId: "1e3fa83b-50c7-4a09-8add-7f155359629c",
    stage: "proxy", reason: "proxy_timeout", elapsedMs: 1_830_000,
  };
  const cancelled = {
    ...event, event: "library.import.proxy_cancelled", reason: "request_aborted",
    importId: "413d19ae-75c6-433b-8d70-c426b0594530", elapsedMs: 173,
  };
  const prefixed = (value) => `[table-web] ${JSON.stringify(value)}`;
  const webStderr = [
    "PRIVATE_NEXT_STDERR",
    "[table-web] PRIVATE_PREFIX_ONLY",
    prefixed({ ...event, event: "library.import.PRIVATE_UNLISTED_EVENT" }),
    prefixed({ ...event, reason: "PRIVATE_UNLISTED_REASON" }),
    prefixed({ ...event, importId: "PRIVATE_MALFORMED_IMPORT_ID" }),
    prefixed({ ...event, message: "PRIVATE_UNEXPECTED_FIELD" }),
    prefixed(event),
    prefixed(cancelled),
  ];
  await withPlay(async ({ child, closed, readOutput }) => {
    assert.ok(child.kill("SIGTERM"));
    assert.ok(await closesWithin(closed, 7_000), "./play did not exit on SIGTERM");
    const output = readOutput();
    assert.doesNotMatch(output, /PRIVATE_/);
    const relayed = output.split("\n").filter((line) => line.startsWith("[table-web] "))
      .map((line) => JSON.parse(line.slice("[table-web] ".length)));
    assert.deepEqual(relayed, [event, cancelled]);
  }, { webStderr });
});

test("./play without service settings opens the default loopback URL in the browser", async () => {
  await withPlay(async ({ output, records: [, daemon, web], tmp }) => {
    const { host, port } = web.binding;
    assert.equal(host, "127.0.0.1");
    assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
    const origin = `http://${host}:${port}`;
    assert.equal(daemon.values.TABLE_BROWSER_ORIGIN, origin);
    assert.equal(web.values.TABLE_BROWSER_ORIGIN, origin);
    assert.ok(output.includes(`The Table is ready: ${origin}/`), output);
    const browserUrl = join(tmp, "browser-url");
    const opened = await poll(async () => {
      if (existsSync(browserUrl)) return (await readFile(browserUrl, "utf8")).trim() || undefined;
    });
    assert.equal(opened, `${origin}/`);
  }, { overrides: { TABLE_NO_BROWSER: undefined } });
});

async function withLoopbackPort(run) {
  const listener = createServer();
  const release = async () => {
    if (listener.listening) {
      await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
  };
  try {
    listener.listen(0, "127.0.0.1");
    await once(listener, "listening");
    await run(listener.address().port, release);
  } finally {
    await release();
  }
}

test("./play serves the configured fixed loopback port without opening a browser", async () => {
  await withLoopbackPort(async (port, release) => {
    await withPlay(async ({ output, records: [, daemon, web], tmp }) => {
      assert.deepEqual(web.binding, { host: "127.0.0.1", port });
      assert.equal(web.values.TABLE_PUBLIC_ORIGIN, publicOrigin);
      assert.equal(web.values.TABLE_BROWSER_ORIGIN, `http://127.0.0.1:${port}`);
      assert.equal(daemon.values.TABLE_PLAYER_AUTHORITY ?? new URL(daemon.values.TABLE_BROWSER_ORIGIN).host,
        `127.0.0.1:${port}`);
      assert.ok(output.includes(`The Table is ready: ${publicOrigin}/`), output);
      assert.equal(await poll(() => existsSync(join(tmp, "browser-url")) || undefined, 250), undefined,
        "Service mode must not invoke the configured browser, even without TABLE_NO_BROWSER");
    }, { overrides: serviceEnv(port), beforeSpawn: release });
  });
});

test("./play refuses to fall back when the service port is occupied", async () => {
  await withLoopbackPort(async (port) => {
    await withPlay(async ({ output, tmp }) => {
      assert.match(output, new RegExp(`\\b${port}\\b|port.+(?:taken|use|occupied)|EADDRINUSE`, "i"));
      assert.ok(!existsSync(join(tmp, "browser-url")));
    }, { overrides: serviceEnv(port), expectedFailure: true });
  });
});

for (const [name, value] of [
  ["TABLE_PORT", "0"],
  ["TABLE_PORT", "65536"],
  ["TABLE_PORT", (port) => `${port}junk`],
  ["TABLE_PUBLIC_ORIGIN", "https://table.example.invalid:3030"],
  ["TABLE_PUBLIC_ORIGIN", "https://table.example.ts.net.example.invalid:3030"],
  ["TABLE_PUBLIC_ORIGIN", "http://table.example.ts.net:3030"],
  ["TABLE_PUBLIC_ORIGIN", `${publicOrigin}/not-an-origin`],
  ["TABLE_PUBLIC_ORIGIN", "not a URL"],
]) {
  test(`./play rejects ${name}=${typeof value === "function" ? "<port>junk" : value} before starting either service`, async () => {
    await withLoopbackPort(async (port, release) => {
      await withPlay(async ({ output, tmp }) => {
        assert.ok(output.includes(name), output);
        for (const role of ["daemon", "web"]) assert.equal(await capture(tmp, role), undefined);
        assert.ok(!existsSync(join(tmp, "browser-url")));
      }, {
        overrides: { ...serviceEnv(port), [name]: typeof value === "function" ? value(port) : value },
        expectedFailure: true, beforeSpawn: release,
      });
    });
  });
}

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
