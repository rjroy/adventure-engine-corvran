import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  dummyKey, host, journal, model, privateDelivery, privateSheet, privateWorld, scene, startProvider,
} from "./provider.mjs";

const web = fileURLToPath(new URL("../../", import.meta.url));
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const bun = process.env.TABLE_BUN ?? "bun";
const browserTools = process.env.TABLE_BROWSER_TOOLS ?? "/tmp/opencode/table-browser-tools";
const { chromium, expect: playwrightExpect } = createRequire(join(browserTools, "package.json"))("@playwright/test");
const expect = playwrightExpect.configure({ timeout: 25_000 });

async function freePort() {
  const probe = createServer();
  const listening = once(probe, "listening");
  probe.listen(0, host);
  await listening;
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

function launch(label, executable, args, cwd, env) {
  const child = spawn(executable, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  let failure;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { logs += chunk; });
  }
  const closed = new Promise((resolve) => {
    child.once("error", (error) => { failure = error; });
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  return {
    logs: () => logs,
    assertRunning() {
      if (failure) throw failure;
      assert.ok(child.exitCode === null && child.signalCode === null, `${label} exited before serving HTTP`);
    },
    async stop(signal = "SIGTERM") {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        return await closed;
      } finally {
        clearTimeout(kill);
      }
    },
  };
}

async function waitForNext(origin, next) {
  for (let attempt = 0; attempt < 120; attempt++) {
    next.assertRunning();
    try {
      const response = await fetch(`${origin}/favicon-32x32.png`, { signal: AbortSignal.timeout(500) });
      await response.body?.cancel();
      return;
    } catch {
      await sleep(250);
    }
  }
  throw new Error("Production Next did not start");
}

async function exercisePage(page, origin, provider, daemon, restart, assertPrivateFree) {
  const player = `${origin}/api/player`;
  const events = [];
  const responses = [];
  const streamResponses = new Map();
  const sentHeaders = new Map();
  const isStream = (url) => new URL(url).pathname === "/api/player/events";
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  cdp.on("Network.eventSourceMessageReceived", (entry) => events.push(entry));
  // Chromium adds Last-Event-ID on native reconnects after the provisional
  // request headers that Playwright exposes. Join the actual headers to the
  // HTTP response by CDP request ID; ExtraInfo can arrive in either order.
  cdp.on("Network.requestWillBeSentExtraInfo", ({ requestId, headers }) => {
    sentHeaders.set(requestId, headers);
  });
  cdp.on("Network.responseReceived", ({ requestId, response }) => {
    if (isStream(response.url)) streamResponses.set(requestId, response);
  });
  function resumesAt(response, cursor, allowQuery = false) {
    return [...streamResponses].some(([id, observed]) => {
      if (observed.url !== response.url() || observed.status !== response.status()) return false;
      const headers = sentHeaders.get(id);
      if (!headers) return false;
      const lastEventID = Object.entries(headers).find(([name]) => name.toLowerCase() === "last-event-id")?.[1];
      const after = allowQuery ? new URL(observed.url).searchParams.get("after") : null;
      return (lastEventID ?? after) === String(cursor);
    });
  }
  page.on("response", (response) => {
    if (!response.url().startsWith(`${player}/`)) return;
    if (isStream(response.url()) && response.ok()) return;
    // Successful event streams stay open. Check their messages via CDP instead.
    const body = response.text();
    void body.catch(() => {});
    responses.push({ body, url: response.url() });
  });

  const snapshot = async () => {
    const response = await page.request.get(`${player}/snapshot`);
    assert.equal(response.status(), 200, "Player snapshot");
    const body = await response.text();
    assertPrivateFree(body, "player snapshot");
    return JSON.parse(body);
  };
  const button = (name) => page.getByRole("button", { name, exact: true });
  const transcript = page.getByRole("region", { name: "Scene transcript" });
  const line = (text) => transcript.getByText(text, { exact: true });
  const checkPanel = page.getByRole("region", { name: "Proposed check" });
  async function expectWaitAvailable() {
    const more = button("More actions");
    await expect(more).toBeEnabled();
    await more.click();
    await expect(button("Wait")).toBeEnabled();
    await more.press("Escape");
    await expect(more).toHaveAttribute("aria-expanded", "false");
  }
  async function command(click, intent) {
    const wanted = page.waitForResponse((response) =>
      response.url() === `${player}/commands` && response.request().method() === "POST");
    void wanted.catch(() => {});
    await click();
    const response = await wanted;
    assert.equal(response.status(), 202, `Player command ${intent.kind}`);
    const body = await response.text();
    assertPrivateFree(body, "command receipt");
    const receipt = JSON.parse(body);
    const submitted = response.request().postDataJSON();
    assert.deepEqual(submitted.intent, intent);
    assert.ok(receipt.key && submitted.key === receipt.key);
    assert.equal(receipt.status, "accepted");
    return receipt;
  }
  async function compose(mode, kind, text) {
    const selector = page.getByRole("combobox", { name: "Response mode", exact: true });
    await selector.selectOption({ label: mode });
    await expect(selector.locator("option:checked")).toHaveText(mode);
    await page.getByRole("textbox", { name: "Message", exact: true }).fill(text);
    return command(() => button("Submit").click(), { kind, text });
  }

  const live = page.waitForResponse((response) =>
    isStream(response.url()) && response.status() === 200);
  void live.catch(() => {});
  const navigation = await page.goto(`${origin}/table`);
  assert.equal(navigation?.status(), 200, "Production GET /table must open the direct-config Table");
  assertPrivateFree(await navigation.text(), "production HTML");
  await expect(page.getByRole("heading", { name: "The Table", level: 1 })).toBeVisible();
  await live;
  await expectWaitAvailable();
  const initial = await snapshot();
  assert.equal(initial.character.id, "kael");
  const documentID = await page.evaluate(() => (window.tableSmokeDocument = crypto.randomUUID()));

  await button("Table menu").click();
  await button("Private journal").click();
  await page.getByRole("textbox", { name: "New note" }).fill(journal);
  await command(() => button("Save note").click(), { kind: "remember", text: journal });
  await expect(page.getByText(journal, { exact: true })).toBeVisible();
  await button("Close journal").click();
  const say = await compose("Say", "say", scene.say);
  await expect(line(scene.whisper)).toBeVisible();
  const act = await compose("Act", "perform_action", scene.act);
  await expect(checkPanel.getByText(scene.stakes, { exact: true })).toBeVisible();
  await expect(checkPanel.getByText("Difficulty: 13", { exact: true })).toBeVisible();
  await expect(button("Accept check")).toBeEnabled();
  const original = (await snapshot()).activeCheck;
  assert.equal(original.difficulty, 13);
  provider.check(2);

  await button("Negotiate").click();
  await page.getByRole("textbox", { name: "What would you change?" }).fill(scene.terms);
  await command(() => button("Send proposal").click(), {
    kind: "check_response", id: original.id, choice: "negotiate", text: scene.terms,
  });
  await expect(checkPanel.getByText(scene.revised, { exact: true })).toBeVisible();
  await expect(checkPanel.getByText("Difficulty: 11", { exact: true })).toBeVisible();
  await expect(button("Accept check")).toBeEnabled();
  const committed = await snapshot();
  assert.equal(committed.floor, "human");
  assert.equal(committed.pending, false);
  assert.notEqual(committed.activeCheck.id, original.id);
  assert.deepEqual(committed.transcript.map(({ text }) => text), [
    scene.say, scene.whisper, scene.act, scene.stakes, scene.revised,
  ]);
  const speech = committed.transcript[0];
  const action = committed.transcript[2];
  assert.equal(speech.kind, "say");
  assert.equal(speech.speaker, initial.character.name);
  assert.ok(say.requestId);
  assert.equal(speech.request, say.requestId);
  assert.equal(action.kind, "perform_action");
  assert.ok(act.requestId);
  assert.equal(action.request, act.requestId);
  assert.deepEqual(committed.memory, [journal]);
  provider.check(3);

  const failed = page.waitForResponse((response) => isStream(response.url()) && response.status() === 502);
  void failed.catch(() => {});
  const stopped = await daemon.stop("SIGKILL");
  assert.equal(stopped.signal, "SIGKILL", "the first daemon must crash with an open browser");
  const disconnected = await failed;
  const error = await disconnected.text();
  assertPrivateFree(error, "reconnect error");
  assert.equal(JSON.parse(error).error.code, "internal_error");
  await expect.poll(() => resumesAt(disconnected, committed.cursor), {
    message: "Chromium's failed native retry must send the committed cursor in Last-Event-ID",
  }).toBe(true);
  await expect(button("Reconnect now")).toBeVisible();
  await expect(button("Accept check")).toBeDisabled();
  for (const { text } of committed.transcript) await expect(line(text)).toHaveCount(1);

  const reconnected = page.waitForResponse((response) => isStream(response.url()) && response.status() === 200);
  void reconnected.catch(() => {});
  const restarted = restart();
  const connection = await reconnected;
  restarted.assertRunning();
  await expect.poll(() => resumesAt(connection, committed.cursor, true), {
    message: "The successful stream must resume from the same committed cursor",
  }).toBe(true);
  await expect(button("Accept check")).toBeEnabled();
  assert.equal(await page.evaluate(() => window.tableSmokeDocument), documentID, "Chromium must keep the same document");
  assert.deepEqual(await snapshot(), committed, "restart must restore the committed projection at the same cursor");
  provider.check(3);

  await command(() => button("Accept check").click(), {
    kind: "check_response", id: committed.activeCheck.id, choice: "accept",
  });
  await expect.poll(provider.outcome, { message: "GM must see the two labeled Apocrypha dice" }).toBeTruthy();
  await expect(line(provider.outcome())).toBeVisible();
  const ask = await compose("Ask", "ask_gm", scene.ask);
  await expect(line(scene.answer)).toBeVisible();
  await expectWaitAvailable();
  const final = await snapshot();
  const expectedLines = [...committed.transcript.map(({ text }) => text), provider.outcome(), scene.ask, scene.answer];
  assert.deepEqual(final.transcript.map(({ text }) => text), expectedLines);
  assert.deepEqual(final.transcript.slice(0, committed.transcript.length), committed.transcript);
  const question = final.transcript.at(-2);
  assert.equal(question.kind, "ask_gm");
  assert.equal(question.private, true);
  assert.ok(ask.requestId);
  assert.equal(question.request, ask.requestId);
  assert.equal(new Set(final.transcript.map(({ id }) => id)).size, expectedLines.length);
  assert.deepEqual(final.memory, [journal]);
  assert.equal(final.activeCheck, undefined);
  assert.equal(final.floor, "human");

  const received = events.map(({ eventName, eventId, data }) => {
    assert.equal(eventName, "player");
    assertPrivateFree(data, "browser SSE");
    const event = JSON.parse(data);
    assert.equal(eventId, String(event.cursor));
    return event;
  });
  assert.deepEqual(received.map(({ cursor }) => cursor),
    Array.from({ length: final.cursor - initial.cursor }, (_, index) => initial.cursor + index + 1),
    "SSE cursors must be contiguous with no duplicate or missing delivery across restart");
  assert.deepEqual(received.filter(({ kind }) => kind === "delivery").map(({ delivery }) => delivery), final.transcript);
  for (const text of expectedLines) await expect(line(text)).toHaveCount(1);
  await expect(transcript).not.toContainText(journal);
  const dom = await page.locator("body").textContent();
  assertPrivateFree(dom, "rendered DOM");
  assert.ok(!dom.includes(journal), "a closed journal is not rendered");

  for (const { body, url } of responses) assertPrivateFree(await body, url);
  provider.check();
}

async function verifyRecordedRoll(adventure, env, provider) {
  // Read the test-owned database only after its daemon closes. Emit just the
  // operation receipts, never checkpoint, participant or journal contents.
  const query = `
    import { Database } from "bun:sqlite";
    const db = new Database(process.argv.at(-1), { readonly: true });
    try {
      const rows = db.query("SELECT work_id, operation_id, payload FROM operations").all();
      console.log(JSON.stringify(rows.map(({ payload, ...id }) => ({ ...id, values: JSON.parse(payload) }))));
    } finally {
      db.close();
    }
  `;
  const { stdout } = await promisify(execFile)(bun, ["--no-install", "--no-env-file", "-e", query,
    join(adventure, "table", "journal.sqlite3")], { env, timeout: 5_000 });
  assert.deepEqual(JSON.parse(stdout), [provider.operation()], "one committed roll for the accepted check");
}

assert.equal(process.platform, "linux", "The real Table launcher requires Linux");
assert.ok(existsSync(join(web, ".next", "BUILD_ID")), "Build production Next before running this smoke");
assert.ok(!existsSync("/etc/opencode"), "The isolated OpenCode worker requires a host without /etc/opencode");
for (const name of [".env", ".env.local", ".env.production", ".env.production.local"]) {
  assert.ok(!existsSync(join(web, name)), `Use a clean web checkout without ${name}`);
}
const nextBin = createRequire(join(web, "package.json")).resolve("next/dist/bin/next");
const dir = await mkdtemp(join(tmpdir(), "table-prod-"));
const daemons = [];
let provider;
let next;
let browser;
try {
  const localEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(dir, "home"),
    TMPDIR: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_STATE_HOME: join(dir, "state"),
  };
  await mkdir(localEnv.HOME, { mode: 0o700 });
  const source = join(repo, "packages/backend/examples/library.json");
  const config = JSON.parse(await readFile(source, "utf8"));
  config.world += ` ${privateWorld}`;
  config.participants.find(({ id }) => id === "miriam").sheet += ` ${privateSheet}`;
  const adventure = join(dir, "library-data");
  const configPath = join(dir, "library.json");
  config.adventureRoot = adventure;
  delete config.packageDirectories;
  await mkdir(adventure, { mode: 0o700 });
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });

  const socket = join(dir, "player.sock");
  const privateValues = [privateWorld, privateSheet, privateDelivery, dummyKey, dir];
  const assertPrivateFree = (body, label) => {
    for (const canary of privateValues) assert.ok(!body.includes(canary), `${label} leaked a private canary or path`);
  };
  provider = await startProvider(socket);
  const port = await freePort();
  const origin = `http://${host}:${port}`;
  const env = {
    ...localEnv,
    TABLE_SOCKET_PATH: socket,
    TABLE_BROWSER_ORIGIN: origin,
  };
  const startDaemon = () => {
    const child = launch("Table daemon", bun, [
      "--no-install", "--no-env-file", join(repo, "packages/backend/src/table-daemon.ts"),
    ], dir, {
      ...env,
      TABLE_CONFIG_PATH: configPath,
      CORVRAN_TEST_PROVIDER: "1",
      CORVRAN_PROVIDER_BASE_URL: provider.url,
      CORVRAN_PROVIDER_API_KEY: dummyKey,
      CORVRAN_PROVIDER_MODEL: model,
      CORVRAN_PROVIDER_CONTEXT_TOKENS: "65536",
    });
    daemons.push(child);
    return child;
  };
  const daemon = startDaemon();
  next = launch("Next", process.execPath, [nextBin, "start", "--hostname", host, "--port", String(port)], web, {
    ...env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  });
  await waitForNext(origin, next);
  // Wait outside the browser so a slow daemon start is not mistaken for recovery.
  await expect.poll(async () => {
    daemon.assertRunning();
    const response = await fetch(`${origin}/api/player/snapshot`, { signal: AbortSignal.timeout(2_000) });
    if (response.ok) assertPrivateFree(await response.text(), "startup snapshot");
    else await response.body?.cancel();
    return response.status;
  }, { message: "Table daemon must serve the player route via Next" }).toBe(200);
  browser = await chromium.launch({
    executablePath: process.env.TABLE_CHROMIUM || "/usr/bin/chromium",
    env: localEnv,
    args: ["--no-proxy-server", "--disable-background-networking"],
  });
  const context = await browser.newContext({ serviceWorkers: "block" });
  let unexpectedTraffic = 0;
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    unexpectedTraffic++;
    return route.abort();
  });
  try {
    await exercisePage(await context.newPage(), origin, provider, daemon, startDaemon, assertPrivateFree);
  } catch (error) {
    // Surface the scripted endpoint's mismatch before a browser timeout.
    provider.check(null);
    throw error;
  }
  assert.equal(unexpectedTraffic, 0, "Chromium attempted traffic outside the local Next origin");
  await browser.close();
  browser = undefined;
  assert.deepEqual(await daemons.at(-1).stop(), { code: 0, signal: null }, "The restarted daemon must shut down cleanly");
  provider.check();
  await verifyRecordedRoll(adventure, localEnv, provider);
  for (const child of [...daemons, next]) {
    assertPrivateFree(child.logs(), "process logs");
    assert.ok(!child.logs().includes(journal), "process logs leaked the human journal");
  }
  console.log("Production Table smoke passed: Next, OpenCode, Apocrypha roll, privacy, and browser recovery.");
} finally {
  try {
    await Promise.all([browser?.close(), ...daemons.map((child) => child.stop()), next?.stop(), provider?.close()]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
