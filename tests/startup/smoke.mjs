import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants, existsSync } from "node:fs";
import {
  access, copyFile, cp, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const interrupted = new AbortController();
const children = new Set();
const exec = promisify(execFile);

function launch(checkout, command, env) {
  const child = spawn(command, [], { cwd: checkout, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, command, output: "", result: undefined, error: undefined };
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { run.output = (run.output + chunk).slice(-24_000); });
  }
  child.once("error", (error) => { run.error = error; });
  child.once("close", (code, signal) => { run.result = { code, signal }; });
  children.add(run);
  return run;
}

function signalGroup({ child }, signal) {
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}

async function waitFor(label, timeout, probe, signal = interrupted.signal) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    signal.throwIfAborted();
    const result = await probe();
    if (result !== undefined) return result;
    await sleep(100, undefined, { signal });
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForStop(run, timeout, signal = interrupted.signal) {
  const result = await waitFor(`${run.command} process group to stop`, timeout, () =>
    !signalGroup(run, 0) ? run.result : undefined, signal);
  children.delete(run);
  return result;
}

async function cleanup(run) {
  const signal = new AbortController().signal;
  signalGroup(run, "SIGTERM");
  try {
    await waitForStop(run, 3_000, signal);
  } catch {
    signalGroup(run, "SIGKILL");
    await waitForStop(run, 3_000, signal);
  }
}

function assertRunning(run) {
  if (run.error) throw run.error;
  assert.equal(run.child.exitCode, null, "./play exited before serving the Table");
  assert.equal(run.child.signalCode, null, "./play stopped before serving the Table");
}

async function runSetup(checkout, env, lockfile) {
  const staleValidator = join(checkout, "packages/web/.next/types/validator.ts");
  const staleMarker = "Startup smoke: stale Next.js route validator";
  await mkdir(dirname(staleValidator), { recursive: true });
  await writeFile(staleValidator, `// ${staleMarker}
export type DeletedAdventure = typeof import("../../app/adventure/[id]/page.js");
export type DeletedDaemonRoute = typeof import("../../app/api/daemon/[...path]/route.js");
`);
  const run = launch(checkout, "./setup", env);
  try {
    const result = await waitFor("./setup to finish", 300_000, () => {
      if (run.error) throw run.error;
      return run.result;
    });
    assert.deepEqual(result, { code: 0, signal: null }, "./setup must exit successfully");
    assert.ok(!signalGroup(run, 0), "./setup left a process running");
    children.delete(run);
    assert.ok(lockfile.equals(await readFile(join(checkout, "bun.lock"))), "./setup changed the frozen lockfile");
    assert.ok((await readFile(join(checkout, "packages/web/.next/BUILD_ID"), "utf8")).trim(),
      "./setup must produce a production web build");
    const validator = await readFile(staleValidator, "utf8");
    assert.ok(!validator.includes(staleMarker), "./setup must replace the stale Next.js route validator");
  } catch (error) {
    console.error(`./setup output:\n${run.output}`);
    throw error;
  }
}

function request(url, options) {
  return fetch(url, {
    ...options,
    redirect: "manual",
    signal: AbortSignal.any([interrupted.signal, AbortSignal.timeout(3_000)]),
  });
}

async function library(origin) {
  const response = await request(`${origin}/api/library`);
  if (response.status !== 200) {
    await response.body?.cancel();
    if ([502, 503].includes(response.status)) return;
    assert.fail(`Adventure library returned HTTP ${response.status}`);
  }
  return response.json();
}

async function openAdventure(origin, id) {
  const response = await request(`${origin}/api/library`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({ kind: "open", id }),
  });
  assert.equal(response.status, 200, `Opening the installed sample returned HTTP ${response.status}`);
  const { adventure, selection } = await response.json();
  assert.equal(adventure.id, id);
  assert.match(selection, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
  return new URLSearchParams({ adventure: id, selection }).toString();
}

async function snapshot(origin, query) {
  const response = await request(`${origin}/api/player/snapshot?${query}`);
  assert.equal(response.status, 200, `Selected Table snapshot returned HTTP ${response.status}`);
  return response.json();
}

async function startTable(checkout, env) {
  const run = launch(checkout, "./play", env);
  const origin = await waitFor("./play to announce its loopback URL", 60_000, () => {
    assertRunning(run);
    return run.output.match(/(?:^|\s)(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\/?(?=\s)/)?.[1];
  });
  const catalog = await waitFor("the same-origin adventure library", 30_000, async () => {
    assertRunning(run);
    try {
      return await library(origin);
    } catch (error) {
      // The announced HTTP listener can still be coming up.
      if (!(error instanceof TypeError) || error.cause?.code !== "ECONNREFUSED") throw error;
    }
  });
  const sample = catalog.adventures.find(({ id }) => id === "council-library");
  assert.ok(sample, "The installed sample must be in the catalog before opening it");
  const query = await openAdventure(origin, sample.id);
  const initial = await snapshot(origin, query);
  assert.equal(initial.version, 1);
  assert.ok(initial.character.id && initial.character.name, "Expected a playable character");
  assert.equal(initial.floor, "human");
  assert.equal(initial.pending, false);
  assert.ok(Number.isSafeInteger(initial.sceneRevision) && initial.sceneRevision >= 0);
  assert.ok(Number.isSafeInteger(initial.cursor) && initial.cursor >= 0);
  return { run, origin, initial, query };
}

async function assertLibraryRoot(origin, note) {
  const root = await request(`${origin}/`);
  assert.equal(root.status, 200, "The root must serve the library rather than redirecting into a save");
  assert.match(root.headers.get("content-type") ?? "", /^text\/html\b/);
  assert.ok(!(await root.text()).includes(note), "A private note must not appear in the page shell");
  const catalog = await library(origin);
  assert.ok(catalog, "The adventure library must remain available after opening a save");
  assert.ok(!JSON.stringify(catalog).includes(note), "A private note must not appear in the catalog");

  const legacy = await request(`${origin}/api/daemon/adventures`);
  await legacy.body?.cancel();
  assert.ok(legacy.status >= 400, "The legacy adventures API must not be available");
}

async function saveNote(origin, query, initial, text) {
  const key = randomUUID();
  const response = await request(`${origin}/api/player/commands?${query}`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
    body: JSON.stringify({
      key, expectedRevision: initial.sceneRevision, intent: { kind: "remember", text },
    }),
  });
  assert.equal(response.status, 202, "The Table must accept a same-origin private note");
  const receipt = await response.json();
  assert.equal(receipt.key, key);
  assert.equal(receipt.status, "accepted");
  await waitFor("the committed note", 10_000, async () => {
    const current = await snapshot(origin, query);
    if (current.memory.includes(text)) {
      assert.deepEqual(current.memory, [text]);
      assert.ok(!JSON.stringify(current.transcript).includes(text), "The note must stay out of the transcript");
      return true;
    }
  });
}

async function stopTable(run) {
  assertRunning(run);
  // Match Ctrl-C in a terminal, including subprocesses sharing its process group.
  assert.ok(signalGroup(run, "SIGINT"), "The Table process group already stopped");
  const { code, signal } = await waitForStop(run, 10_000);
  assert.ok(code === 0 || code === 130 || signal === "SIGINT", `./play did not stop cleanly: ${code ?? signal}`);
}

function profileFile(part) {
  return /^\.env(?:\.|$)|^\.(?:git|npmrc|netrc|bun|corvran|config|cache|local|opencode|ssh|gnupg|aws|xdg)$/i.test(part);
}

function excludedSource(path) {
  return path.split("/").some((part) => profileFile(part)
    || /^(?:node_modules|dist|adventures|secrets?|credentials?|\.next)$/i.test(part)
    || /\.(?:key|pem|p12|pfx|sqlite3?|db|tsbuildinfo)$/i.test(part));
}

async function copyCheckout(source, checkout) {
  const { stdout } = await exec("git", [
    "--no-optional-locks", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--",
    "play", "setup", "package.json", "bun.lock", "bunfig.toml", "tsconfig.json",
    "scripts", "packages/backend", "packages/shared", "packages/web",
    "plugins/apocrypha-system", "plugins/d20-system", "plugins/daggerheart-system",
  ], { cwd: source, maxBuffer: 8 * 1024 * 1024, signal: interrupted.signal });
  await mkdir(checkout, { mode: 0o700 });
  for (const path of new Set(stdout.split("\0").filter(Boolean))) {
    interrupted.signal.throwIfAborted();
    if (excludedSource(path)) continue;
    const from = join(source, path);
    const info = await lstat(from).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    // Never copy links or follow a linked ancestor into the original checkout or profile.
    if (!info?.isFile() || await realpath(from) !== from) continue;
    const to = join(checkout, path);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to, constants.COPYFILE_FICLONE);
  }
}

async function copyInstalledDependencies(source, checkout) {
  // Copy the full isolated install so Bun can reuse it without reconstructing
  // registry cache entries. No hard links or symlinks back to the source.
  const store = join(source, "node_modules/.bun");
  assert.ok((await lstat(store)).isDirectory() && await realpath(store) === store,
    "The smoke requires the workspace's installed Bun package store");
  for (const path of ["node_modules", ...["backend", "shared", "web"].map((name) => `packages/${name}/node_modules`)]) {
    const from = join(source, path);
    assert.ok((await lstat(from)).isDirectory() && await realpath(from) === from,
      `The smoke requires a local install at ${path}`);
    await cp(from, join(checkout, path), {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      verbatimSymlinks: true,
      filter: async (entry) => {
        interrupted.signal.throwIfAborted();
        if (basename(entry) !== ".bun" && profileFile(basename(entry))) return false;
        if (!(await lstat(entry)).isSymbolicLink()) return true;
        const link = await readlink(entry);
        const target = resolve(dirname(entry), link);
        assert.ok(!isAbsolute(link) && (target === source || target.startsWith(`${source}/`)),
          `Installed dependency link escapes the checkout: ${entry.slice(source.length + 1)}`);
        return true;
      },
    });
  }
}

async function isolatedEnvironment(dir, deniedProxy) {
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  const opener = join(bin, "browser-opener");
  const opened = join(dir, "browser-opened");
  const env = {
    PATH: [bin, dirname(process.execPath), process.env.PATH ?? "/usr/bin:/bin"].join(":"),
    HOME: home,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_RUNTIME_DIR: join(dir, "runtime"),
    TMPDIR: dir,
    BUN_INSTALL_CACHE_DIR: join(dir, "bun-cache"),
    CORVRAN_TEST_FIXTURE: "1",
    TABLE_NO_BROWSER: "1",
    BROWSER: opener,
    SMOKE_BROWSER_MARKER: opened,
    NEXT_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
    NODE_USE_ENV_PROXY: "1",
    NO_PROXY: "localhost,127.0.0.1,::1",
    no_proxy: "localhost,127.0.0.1,::1",
  };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    env[name] = deniedProxy;
  }
  await Promise.all([home, bin, env.XDG_RUNTIME_DIR].map((path) => mkdir(path, { mode: 0o700 })));
  await writeFile(opener, '#!/bin/sh\nprintf "%s\\n" "$0" >> "$SMOKE_BROWSER_MARKER"\nexit 1\n', { mode: 0o700 });
  await Promise.all(["xdg-open", "gio", "open", "sensible-browser"].map((name) => symlink(opener, join(bin, name))));
  return { env, opened };
}

async function main() {
  assert.equal(process.platform, "linux", "The Table launcher requires Linux");
  const source = await realpath(repo);
  const dir = await mkdtemp(join(tmpdir(), "table-startup-"));
  let blockedConnections = 0;
  // Clients honoring proxy variables cannot accidentally reach a registry or provider.
  const deny = createServer((socket) => {
    blockedConnections++;
    socket.destroy();
  });
  const onInterrupt = () => interrupted.abort(new Error("Startup smoke interrupted"));
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onInterrupt);
  try {
    deny.listen(0, "127.0.0.1");
    await once(deny, "listening");
    const { env, opened } = await isolatedEnvironment(dir, `http://127.0.0.1:${deny.address().port}`);
    const checkout = join(dir, "checkout");
    await copyCheckout(source, checkout);
    for (const command of ["setup", "play"]) await access(join(checkout, command), constants.X_OK);
    const lockfile = await readFile(join(checkout, "bun.lock"));
    await copyInstalledDependencies(source, checkout);
    const note = `Startup smoke private note ${randomUUID()}`;

    await runSetup(checkout, env, lockfile);
    const first = await startTable(checkout, env);
    assert.deepEqual(first.initial.memory, [], "A disposable profile must start with no notes");
    await assertLibraryRoot(first.origin, note);
    await saveNote(first.origin, first.query, first.initial, note);
    await stopTable(first.run);

    await runSetup(checkout, env, lockfile);
    const second = await startTable(checkout, env);
    assert.deepEqual(second.initial.character, first.initial.character, "Relaunch must restore the same character");
    assert.deepEqual(second.initial.memory, [note], "The private note must survive stopping, setup, and relaunching");
    assert.ok(!JSON.stringify(second.initial.transcript).includes(note), "The restored note must stay out of the transcript");
    const stale = await request(`${second.origin}/api/player/snapshot?${first.query}`);
    await stale.body?.cancel();
    assert.ok(stale.status >= 400 && stale.status < 500, "Relaunch must reject the old selection");
    await assertLibraryRoot(second.origin, note);
    await stopTable(second.run);

    assert.ok(!existsSync(opened), "./play invoked a browser opener despite TABLE_NO_BROWSER=1");
    assert.equal(blockedConnections, 0, "./setup or ./play attempted external traffic");
    console.log("Startup smoke passed: setup, library root, and private note after reopening the sample.");
  } catch (error) {
    for (const { command, output } of children) console.error(`${command} output:\n${output}`);
    if (blockedConnections) console.error(`Blocked ${blockedConnections} outbound proxy connection(s).`);
    throw error;
  } finally {
    try {
      await Promise.all([...children].map(cleanup));
      await rm(dir, { recursive: true, force: true });
      await assert.rejects(lstat(dir), { code: "ENOENT" });
    } finally {
      if (deny.listening) await new Promise((resolve) => deny.close(resolve));
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onInterrupt);
    }
  }
}

await main();
