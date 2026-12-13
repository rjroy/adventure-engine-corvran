import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { forbidden, playerRules, scene } from "./player-fixture.mjs";

const browserTools = process.env.TABLE_BROWSER_TOOLS ?? "/tmp/opencode/table-browser-tools";
const { chromium, expect: playwrightExpect } = createRequire(join(browserTools, "package.json"))("@playwright/test");
const expect = playwrightExpect.configure({ timeout: 10_000 });
const web = fileURLToPath(new URL("../../", import.meta.url));
const next = createRequire(join(web, "package.json")).resolve("next/dist/bin/next");
const host = "127.0.0.1";

async function freePort() {
  const probe = createServer().listen(0, host);
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((err) => err ? reject(err) : resolve()));
  return port;
}

async function waitForNext(origin, child) {
  for (let attempt = 0; attempt < 120; attempt++) {
    assert.equal(child.exitCode, null, "Next exited before serving HTTP");
    try {
      await fetch(`${origin}/favicon.ico`, { signal: AbortSignal.timeout(500) });
      return;
    } catch {
      await sleep(250);
    }
  }
  throw new Error(`Next did not start at ${origin}`);
}

function fixtureProcess(socket, origin) {
  let worker;
  function reply() {
    return once(worker, "message", { signal: AbortSignal.timeout(5_000) }).then(([message]) => {
      if (message.error) throw new Error(message.error);
      return message.value;
    });
  }
  async function call(action, argument) {
    const received = reply();
    worker.send({ action, argument });
    return received;
  }
  return {
    async start(restored) {
      assert.equal(worker, undefined, "Stop the previous fixture process before starting another");
      worker = fork(new URL("./player-fixture-worker.mjs", import.meta.url), [socket, origin]);
      const ready = reply();
      worker.send({ restored });
      return ready;
    },
    inspect: () => call("inspect"),
    answer: () => call("answer"),
    pause: (reason) => call("pause", reason),
    pauseForNarration: () => call("pauseForNarration"),
    detach: () => call("detach"),
    repauseNextResume: () => call("repauseNextResume"),
    enableEvents: () => call("enableEvents"),
    offerRules: () => call("offerRules"),
    async stop() {
      const exited = once(worker, "exit");
      const saved = await call("stop");
      const [code] = await exited;
      worker = undefined;
      assert.equal(code, 0, "The previous fixture process did not stop cleanly");
      return saved;
    },
    async dispose() {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, "exit");
        worker.kill("SIGKILL");
        await exited;
      }
    },
  };
}

function assertPrivateFree(body, label) {
  for (const marker of forbidden) assert.ok(!body.includes(marker), `${label} leaked ${marker}`);
}

async function readPlayerResponse(response, status) {
  const body = await response.text();
  assertPrivateFree(body, response.url());
  assert.equal(response.status(), status, `${response.url()} returned ${body}`);
  return JSON.parse(body);
}

async function exerciseTable(page, fixture, firstPid, origin, socket) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  const frames = [];
  cdp.on("Network.eventSourceMessageReceived", ({ eventName, eventId, data }) => {
    frames.push({ eventName, eventId, data });
  });

  const playerResponse = (path) => page.waitForResponse(`${origin}/api/player/${path}`, { timeout: 15_000 });
  const firstSnapshot = playerResponse("snapshot");
  // Diagnose a wrong landing page before waiting for the Table API.
  void firstSnapshot.catch(() => {});
  const navigation = await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  assert.equal(navigation?.status(), 200, "GET / must open the playable Table");
  await expect(page.getByRole("heading", { name: "The Table", level: 1 })).toBeVisible();
  const initial = await readPlayerResponse(await firstSnapshot, 200);
  assert.equal(initial.character.id, "kael");
  assert.equal(initial.cursor, 1);
  assert.equal(initial.rules, undefined);

  const transcript = page.getByRole("region", { name: /transcript/i });
  const line = (text) => transcript.getByText(text, { exact: true });
  const message = page.getByRole("textbox", { name: /message|intent/i });
  const send = page.getByRole("button", { name: /^(send|submit)$/i });
  const control = (name) => page.getByRole("button", { name, exact: true });
  const keys = new Set();
  async function submit(clickOrPress, intent, revision = 4) {
    const count = (await fixture.inspect()).commands.length;
    const [response] = await Promise.all([playerResponse("commands"), clickOrPress()]);
    const receipt = await readPlayerResponse(response, 202);
    const { commands } = await fixture.inspect();
    const command = commands[count];
    assert.deepEqual(command, { key: receipt.key, expectedRevision: revision, intent });
    assert.deepEqual(receipt, { version: 1, key: command.key, status: "accepted" });
    assert.ok(command.key && !keys.has(command.key), "Each new intent needs its own idempotency key");
    keys.add(command.key);
    assert.equal(commands.length, count + 1, "One gesture must submit exactly one command");
  }
  async function compose(mode, text, kind, keyboard = false) {
    await page.getByText(mode, { exact: true }).click();
    await message.fill(text);
    await submit(() => keyboard ? send.press("Enter") : send.click(), { kind, text });
  }
  async function expectTurnBlocked() {
    // An empty composer is normally disabled too. Try a nonempty draft when
    // the UI permits editing so that emptiness cannot satisfy the assertion.
    if (await message.isEditable()) await message.fill("Try to act without the floor");
    await expect(send).toBeDisabled();
  }

  await expect(line(scene.intro)).toBeVisible();
  await expect.poll(async () => (await fixture.inspect()).views[0]?.after).toBe("1");
  await compose("Ask", scene.question, "ask_gm", true);
  await expect(line(scene.answer)).toHaveCount(0);
  assert.equal((await fixture.inspect()).letterTaken, false, "An accepted question must not take the letter");

  const { cursor: pendingCursor, views: beforeRefresh } = await fixture.inspect();
  const freshSnapshot = playerResponse("snapshot");
  await page.reload({ waitUntil: "domcontentloaded" });
  const pending = await readPlayerResponse(await freshSnapshot, 200);
  assert.equal(pending.cursor, pendingCursor);
  assert.equal(pending.pending, true);
  assert.equal(pending.floor, "table");
  await expect(line(scene.intro)).toHaveCount(1);
  await expectTurnBlocked();
  await expect.poll(async () => (await fixture.inspect()).views.slice(beforeRefresh.length).some(
    ({ after }) => after === String(pendingCursor),
  )).toBe(true);

  const answerCursor = await fixture.answer();
  await expect(line(scene.answer)).toBeVisible();
  const documentId = await page.evaluate(() => (window.tableSmokeDocument = crypto.randomUUID()));
  // WEB-02: keep this browser and Next alive while the socket owner exits.
  // Do not restart it until an automatic reconnect demonstrably fails.
  const failedReconnect = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/player/events" && response.status() === 502,
  { timeout: 15_000 });
  void failedReconnect.catch(() => {});
  const saved = await fixture.stop();
  const failure = await failedReconnect;
  const error = await readPlayerResponse(failure, 502);
  assert.equal(error.error.code, "internal_error");
  assert.ok(error.error.message, "Reconnect failure must have a readable message");
  assert.ok(!JSON.stringify(error).includes(socket), "Reconnect error exposed the Unix socket path");
  assert.equal(await failure.request().headerValue("last-event-id"), String(answerCursor));
  await expect(control("Reconnect now")).toBeVisible();
  await expectTurnBlocked();
  await expect(line(scene.answer)).toHaveCount(1);
  assert.equal(saved.snapshot.pending, true);
  assert.equal(saved.snapshot.cursor, answerCursor);

  const restartedPid = await fixture.start(saved);
  assert.notEqual(restartedPid, firstPid, "The fixture must restart in a new process");
  await expect(page.getByText(scene.restartPause, { exact: true })).toBeVisible();
  const { views: recoveredViews } = await fixture.inspect();
  assert.ok(recoveredViews.some(({ after, lastEventId }) =>
    (lastEventId ?? after) === String(answerCursor)), "Recovery must start from the last good cursor");
  await expect(control("Resume")).toBeEnabled();
  await submit(() => control("Resume").click(), { kind: "resume" });
  await expect(line(scene.resumedAfterRestart)).toHaveCount(1);
  const { views: beforeDetach, cursor: resumedCursor } = await fixture.inspect();
  await fixture.detach();
  await expect.poll(async () => (await fixture.inspect()).views.slice(beforeDetach.length).some(
    ({ lastEventId }) => lastEventId === String(resumedCursor),
  ), { message: "The Next proxy must forward the browser's Last-Event-ID" }).toBe(true);
  await expect(line(scene.intro)).toHaveCount(1);
  await expect(line(scene.answer)).toHaveCount(1);
  assert.equal(await page.evaluate(() => window.tableSmokeDocument), documentId,
    "Recovery must not require a page navigation");
  await expect(line(scene.consequence)).toHaveCount(0);
  assert.equal((await fixture.inspect()).letterTaken, false, "Ask still has no action side effect after replay");

  await compose("Say", scene.speech, "say");
  await expect(line(scene.reply)).toBeVisible();
  await compose("Act", scene.action, "perform_action");
  await expect(line(scene.consequence)).toHaveCount(1);
  assert.equal((await fixture.inspect()).letterTaken, true);

  const note = page.getByRole("textbox", { name: /journal|note/i });
  const openJournal = async () => {
    if (!(await note.isVisible())) await page.getByRole("button", { name: /^(private )?journal$/i }).click();
  };
  await openJournal();
  await expect(page.getByText(scene.journal, { exact: true })).toBeVisible();
  await note.fill(scene.note);
  await submit(() => page.getByRole("button", { name: /^(save note|remember)$/i }).click(),
    { kind: "remember", text: scene.note }, 5);
  await expect(page.getByText(scene.note, { exact: true })).toBeVisible();
  await expect(transcript).not.toContainText(scene.journal);
  await expect(transcript).not.toContainText(scene.note);
  const journalSnapshot = playerResponse("snapshot");
  await page.reload({ waitUntil: "domcontentloaded" });
  const refreshed = await readPlayerResponse(await journalSnapshot, 200);
  assert.ok(refreshed.memory.includes(scene.note));
  await expect(line(scene.consequence)).toHaveCount(1);
  await openJournal();
  await expect(page.getByText(scene.note, { exact: true })).toBeVisible();
  await expect(transcript).not.toContainText(scene.note);

  assert.ok((await fixture.inspect()).requests.every((route) => [
    "GET /player/snapshot", "POST /player/commands", "GET /player/events",
  ].includes(route)), "The Table socket received a request outside the player allowlist");

  for (const text of [scene.answer, scene.resumedAfterRestart]) {
    assert.equal(frames.filter(({ eventName, data }) => eventName === "player" && data.includes(text)).length,
      1, `Chromium must receive exactly one SSE delivery of "${text}"`);
  }
  for (const { data } of frames) assertPrivateFree(data, "browser SSE");
  assertPrivateFree(await page.locator("body").textContent(), "rendered Table DOM");
  console.log("WEB-02: browser recovered after a failed reconnect and fixture process restart.");

  // WEB-01: the first Resume has settled. A later automatic pause must not
  // revive that old submission and disable the next Resume.
  await submit(() => control("Pause").click(), { kind: "pause" }, 5);
  await expect(control("Resume")).toBeEnabled();
  await expectTurnBlocked();
  await submit(() => control("Resume").click(), { kind: "resume" }, 5);
  await expect(control("Wait")).toBeEnabled();
  await fixture.pause(scene.budgetPause);
  await expect(page.getByText(scene.budgetPause, { exact: true })).toBeVisible();
  await expect(control("Resume"), "WEB-01: a later automatic pause must allow another Resume").toBeEnabled();
  await expectTurnBlocked();
  await submit(() => control("Resume").click(), { kind: "resume" }, 5);
  await expect(control("Wait")).toBeEnabled();
  await expect(page.getByText(scene.budgetPause, { exact: true })).toHaveCount(0);

  // Exercise the snapshot-only path: neither the completed Resume nor the
  // automatic pause is delivered by SSE before recovery.
  await submit(() => control("Pause").click(), { kind: "pause" }, 5);
  await expect(control("Resume")).toBeEnabled();
  const beforeOfflineResume = await fixture.inspect();
  const offlineDocument = await page.evaluate(() => (window.tableSmokeDocument = crypto.randomUUID()));
  await fixture.repauseNextResume();
  const unavailableEvents = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/player/events" && response.status() >= 500,
  { timeout: 15_000 });
  const fallbackSnapshot = playerResponse("snapshot");
  void unavailableEvents.catch(() => {});
  void fallbackSnapshot.catch(() => {});
  await submit(() => control("Resume").click(), { kind: "resume" }, 5);
  const unavailable = await unavailableEvents;
  await readPlayerResponse(unavailable, unavailable.status());
  const fallback = await readPlayerResponse(await fallbackSnapshot, 200);
  assert.equal(fallback.cursor, beforeOfflineResume.cursor + 2, "The snapshot must follow both offline transitions");
  assert.equal(fallback.floor, "paused");
  assert.equal(fallback.pending, true);
  assert.equal(fallback.pauseReason, scene.offlinePause);
  await expect(page.getByText(scene.offlinePause, { exact: true })).toBeVisible();

  const restoredFeed = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/player/events" && url.searchParams.get("after") === String(fallback.cursor)
      && response.status() === 200;
  }, { timeout: 15_000 });
  void restoredFeed.catch(() => {});
  await fixture.enableEvents();
  await restoredFeed;
  const offlineIds = new Set([String(fallback.cursor - 1), String(fallback.cursor)]);
  assert.ok(!frames.some(({ eventId }) => offlineIds.has(eventId)),
    "Recovery must not have seen either offline transition via SSE");
  assert.equal(await page.evaluate(() => window.tableSmokeDocument), offlineDocument);
  assert.equal((await fixture.inspect()).commands.length, beforeOfflineResume.commands.length + 1,
    "Reconnect must not resubmit the accepted Resume");
  await expect(control("Resume"), "Resume must allow a new command after snapshot-only recovery").toBeEnabled();
  await submit(() => control("Resume").click(), { kind: "resume" }, 5);
  await expect(control("Wait")).toBeEnabled();
  assert.equal((await fixture.inspect()).commands.length, beforeOfflineResume.commands.length + 2);

  // Rules are delivered on the player snapshot, not by opening a raw file.
  await fixture.offerRules();
  const rulesSnapshot = playerResponse("snapshot");
  await page.reload({ waitUntil: "domcontentloaded" });
  assert.deepEqual((await readPlayerResponse(await rulesSnapshot, 200)).rules, playerRules);
  const rulesControl = control("Rules").or(page.locator("summary").filter({ hasText: /^Rules$/ }));
  await expect(rulesControl).toBeVisible();
  await rulesControl.press("Enter");
  await expect(page.getByText(playerRules.introduction, { exact: true })).toBeVisible();
  for (const { text } of playerRules.references) await expect(page.getByText(text, { exact: true })).toBeVisible();
  for (const { data } of frames) assertPrivateFree(data, "browser SSE");
  assertPrivateFree(await page.locator("body").textContent(), "rendered Table DOM with Rules open");

  const narrationId = await fixture.pauseForNarration();
  const narrationSnapshot = playerResponse("snapshot");
  await page.reload({ waitUntil: "domcontentloaded" });
  const narration = await readPlayerResponse(await narrationSnapshot, 200);
  assert.equal(narration.floor, "paused");
  assert.equal(narration.canSkipNarration, true);
  assert.equal(narration.narrationId, narrationId);
  await expect(page.getByText(scene.narrationPause, { exact: true })).toBeVisible();
  const useGmResponse = control("Use GM response");
  await expect(useGmResponse).toBeVisible();
  await expect(useGmResponse).toBeEnabled();
  await submit(() => useGmResponse.press("Enter"), { kind: "skip_narration", narrationId }, 5);
  await expect(control("Wait")).toBeEnabled();
  await expect(useGmResponse).toHaveCount(0);

  await submit(() => control("Pause").click(), { kind: "pause" }, 5);
  await expect(control("Resume")).toBeEnabled();
  await expect(useGmResponse).toHaveCount(0);
}

async function assertLegacyRoutesUnavailable(request, origin, fixture) {
  const { requests: before } = await fixture.inspect();
  for (const path of [
    "/adventure/letter",
    "/api/daemon/adventures",
    "/api/daemon/adventures/letter/history",
    "/api/daemon/player/snapshot",
  ]) {
    const response = await request.get(`${origin}${path}`, { maxRedirects: 0 });
    assert.equal(response.status(), 404, `GET ${path} must be unavailable without redirecting`);
    const body = await response.text();
    assertPrivateFree(body, path);
    for (const note of [scene.journal, scene.note]) assert.ok(!body.includes(note), `${path} leaked the player journal`);
  }
  assert.deepEqual((await fixture.inspect()).requests, before, "No legacy request may reach the Table socket");
}

const dir = await mkdtemp("/tmp/opencode/table-smoke-");
let fixture;
let child;
let browser;
try {
  const port = await freePort();
  const origin = `http://${host}:${port}`;
  const socket = join(dir, "player.sock");
  fixture = fixtureProcess(socket, origin);
  const firstPid = await fixture.start();
  child = spawn(process.execPath, [next, "dev", "--hostname", host, "--port", String(port)], {
    cwd: web,
    stdio: "inherit",
    env: {
      ...process.env,
      NEXT_TELEMETRY_DISABLED: "1",
      [process.env.TABLE_SMOKE_SOCKET_ENV ?? "TABLE_SOCKET_PATH"]: socket,
      [process.env.TABLE_SMOKE_ORIGIN_ENV ?? "TABLE_BROWSER_ORIGIN"]: origin,
      // If the removed proxy is ever reintroduced, trap its requests in the
      // existing fixture rather than letting it reach a local legacy daemon.
      DAEMON_SOCKET_PATH: socket,
    },
  });
  await waitForNext(origin, child);
  browser = await chromium.launch({ executablePath: process.env.TABLE_CHROMIUM || "/usr/bin/chromium" });
  const context = await browser.newContext();
  const page = await context.newPage();
  await exerciseTable(page, fixture, firstPid, origin, socket);
  await page.close(); // Isolate the socket log from the browser's live Table requests.
  await assertLegacyRoutesUnavailable(context.request, origin, fixture);
  console.log("Table browser smoke passed.");
} finally {
  await browser?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  await fixture?.dispose();
  await rm(join(dir, "player.sock"), { force: true });
  await rmdir(dir);
}
