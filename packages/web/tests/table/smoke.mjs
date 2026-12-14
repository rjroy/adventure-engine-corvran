import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, rmdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { forbidden, longScene, playerRules, scene } from "./player-fixture.mjs";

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
    async start(options = {}) {
      assert.equal(worker, undefined, "Stop the previous fixture process before starting another");
      worker = fork(new URL("./player-fixture-worker.mjs", import.meta.url), [socket, origin]);
      const ready = reply();
      worker.send(options);
      return ready;
    },
    inspect: () => call("inspect"),
    answer: () => call("answer"),
    observe: () => call("observe"),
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
  const navigation = await page.goto(`${origin}/table`, { waitUntil: "domcontentloaded" });
  assert.equal(navigation?.status(), 200, "GET /table must open the direct-config Table");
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

  const restartedPid = await fixture.start({ restored: saved });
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

// Measure text inside both the page viewport and any enclosing scroll container.
// Accept any readable instance, including a separate latest-story view.
async function expectReadableInView(locator, message) {
  await expect.poll(() => locator.evaluateAll(async (nodes) => {
    const ratios = await Promise.all(nodes
      .filter((node) => node.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
      .map((node) => new Promise((resolve) => {
        const observer = new IntersectionObserver(([entry]) => {
          observer.disconnect();
          resolve(entry.intersectionRatio);
        });
        observer.observe(node);
      })));
    return Math.max(0, ...ratios);
  }), { message }).toBeGreaterThanOrEqual(0.9);
}

async function exerciseNarrativeVisibility(page, fixture, origin) {
  const line = (text) => page.getByText(text, { exact: true });
  const oldest = line(longScene.history[0]);
  const consequence = line(longScene.consequence);
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  const snapshotUrl = `${origin}/api/player/snapshot`;

  await page.goto(`${origin}/table`, { waitUntil: "domcontentloaded" });
  await expect.poll(async () => (await fixture.inspect()).views[0]?.after).toBe("16");
  await oldest.scrollIntoViewIfNeeded();
  await expect(oldest).toBeInViewport({ ratio: 0.9 });

  assert.equal(await fixture.observe(), 17);
  await expect(line(longScene.passiveObservation).first()).toBeAttached();
  await expect(oldest, "A passive observation must not interrupt reading earlier history")
    .toBeInViewport({ ratio: 0.9 });

  await page.getByText("Act", { exact: true }).click();
  await page.getByRole("textbox", { name: /message|intent/i }).fill(longScene.action);
  const [receipt] = await Promise.all([
    page.waitForResponse(`${origin}/api/player/commands`, { timeout: 15_000 }),
    page.getByRole("button", { name: /^(send|submit)$/i }).click(),
  ]);
  await readPlayerResponse(receipt, 202);
  assert.deepEqual(receipt.request().postDataJSON().intent, { kind: "perform_action", text: longScene.action });
  await expect(resume).toBeEnabled();
  await expect(line(scene.budgetPause)).toBeVisible();

  const committed = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.equal(committed.cursor, 19);
  assert.equal(committed.floor, "paused");
  assert.equal(committed.pending, true);
  assert.deepEqual(committed.transcript.at(-1), {
    id: "stairwell", kind: "observation", text: longScene.consequence,
  });
  await expectReadableInView(consequence, "Act’s observation must be readable when the next state pauses the Table");

  await oldest.scrollIntoViewIfNeeded();
  await expect(oldest, "Earlier history must still be readable after Act").toBeInViewport({ ratio: 0.9 });

  // Reopen from earlier history so a remembered bottom scroll cannot satisfy the check.
  const [reopened] = await Promise.all([
    page.waitForResponse(snapshotUrl, { timeout: 15_000 }),
    page.reload({ waitUntil: "domcontentloaded" }),
  ]);
  assert.equal((await readPlayerResponse(reopened, 200)).cursor, 19);
  await expect(resume).toBeEnabled();
  await expectReadableInView(consequence, "Reopening the paused Table must show the latest observation");
}

async function exercisePausedSave(page, fixture, origin) {
  const snapshotUrl = `${origin}/api/player/snapshot`;
  const text = (value) => page.getByText(value, { exact: true });
  const latest = text(longScene.history.at(-1));
  const paused = page.getByText(/\bpaused\b/i);
  const resuming = page.getByText(/^(?:(?:the table is )?(?:resuming|retrying)|resume requested|scene resolving)\b/i);
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  const wait = page.getByRole("button", { name: "Wait", exact: true });
  const entries = page.getByRole("region", { name: /transcript/i }).getByRole("listitem");
  const body = page.locator("body");

  const [response] = await Promise.all([
    page.waitForResponse(snapshotUrl, { timeout: 15_000 }),
    page.goto(`${origin}/table`, { waitUntil: "domcontentloaded" }),
  ]);
  const saved = await readPlayerResponse(response, 200);
  assert.equal(saved.floor, "paused");
  assert.equal(saved.pauseReason, scene.genericPause);
  assert.equal(saved.transcript.at(-1).text, longScene.history.at(-1));
  await expect(entries).toHaveCount(saved.transcript.length);
  const visibleHistory = await entries.allTextContents();

  async function expectPublicHistory(stage) {
    await expectReadableInView(latest, `${stage}: the last delivered observation must still be readable`);
    await expect(entries).toHaveText(visibleHistory);
    await expect(body).not.toContainText(/(?:a response|an answer) is still pending/i);
    assertPrivateFree(await body.textContent(), stage);
  }

  async function expectPaused(reason, stage) {
    await expect(resume).toBeEnabled();
    await expect(resume).toBeInViewport({ ratio: 0.9 });
    await expectReadableInView(paused, `${stage}: paused state must be apparent without scrolling`);
    await expectReadableInView(text(reason), `${stage}: explain how to retry`);
    await expect(wait).toBeDisabled();
    await expectPublicHistory(stage);
  }

  await expectPaused(scene.genericPause, "Opening the paused save");

  // A retry can pause with the original generic reason or with more specific
  // retry guidance. Neither result delivers new story text.
  for (const reason of [scene.genericPause, scene.transientPause]) {
    const [receipt] = await Promise.all([
      page.waitForResponse(`${origin}/api/player/commands`, { timeout: 15_000 }),
      resume.click(),
    ]);
    await readPlayerResponse(receipt, 202);
    const { intent, expectedRevision } = receipt.request().postDataJSON();
    assert.deepEqual(intent, { kind: "resume" });
    assert.equal(expectedRevision, saved.sceneRevision);
    await expectReadableInView(resuming, "Resume must show that the retry is in progress, not leave the Table looking paused");
    await expect(wait).toBeDisabled();
    await expectPublicHistory("Retry in progress");

    await fixture.pause(reason);
    await expect(resuming).toHaveCount(0);
    await expectPaused(reason, "The retry paused again");
  }

  const final = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.deepEqual(final.transcript, saved.transcript);
  assert.equal(final.sceneRevision, saved.sceneRevision);
  assert.equal(final.pauseReason, scene.transientPause);
  console.log("Paused-save retry: the latest observation stayed readable through Resume and both retry outcomes.");
}

async function exercisePauseFromComposer(page, fixture, origin) {
  const snapshotUrl = `${origin}/api/player/snapshot`;
  const pause = page.getByRole("button", { name: "Pause", exact: true });
  const resume = page.getByRole("button", { name: "Resume", exact: true });
  const send = page.getByRole("button", { name: /^(send|submit)$/i });
  const entries = page.getByRole("region", { name: /transcript/i }).getByRole("listitem");
  const question = "Can I see what the latch is attached to?";

  const [opened] = await Promise.all([
    page.waitForResponse(snapshotUrl, { timeout: 15_000 }),
    page.goto(`${origin}/table`, { waitUntil: "domcontentloaded" }),
  ]);
  const initial = await readPlayerResponse(opened, 200);
  assert.equal(initial.floor, "human");
  assert.equal(initial.pending, false);
  await expect(entries).toHaveCount(initial.transcript.length);
  const visibleHistory = await entries.allTextContents();

  await page.getByText("Ask", { exact: true }).click();
  await page.getByRole("textbox", { name: /message|intent/i }).fill(question);
  await send.evaluate((button) => button.scrollIntoView({ block: "center" }));
  await expect(send).toBeInViewport({ ratio: 0.9 });
  await expect(pause).toBeVisible();
  await expect(pause, "UI-01: start at the composer, outside the playback controls").not.toBeInViewport();

  const [receipt] = await Promise.all([
    page.waitForResponse(`${origin}/api/player/commands`, { timeout: 15_000 }),
    send.click(),
  ]);
  await readPlayerResponse(receipt, 202);
  assert.deepEqual(receipt.request().postDataJSON().intent, { kind: "ask_gm", text: question });
  const working = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.equal(working.floor, "table");
  assert.equal(working.pending, true);

  // The provider pauses after acceptance and before delivering any new text.
  // From here, only observe the viewport: scrolling would mask the regression.
  await fixture.pause(scene.transientPause);
  await expectReadableInView(page.getByText(/\bpaused\b/i),
    "UI-01: show the pause, not just an accepted receipt, after submitting from the composer");
  await expectReadableInView(page.getByText(scene.transientPause, { exact: true }),
    "UI-01: retry guidance must be readable without scrolling");
  await expect(resume).toBeEnabled();
  await expectReadableInView(resume, "UI-01: Resume must be in view without scrolling");
  await expect(entries).toHaveText(visibleHistory);

  const paused = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.equal(paused.floor, "paused");
  assert.deepEqual(paused.transcript, initial.transcript);
  console.log("UI-01: the provider pause and Resume were visible after submitting from the mobile composer.");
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

const dir = await mkdtemp(join(tmpdir(), "table-smoke-"));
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
  await fixture.stop();
  await fixture.start({ pauseAfterAct: true });
  const narrativePage = await browser.newPage({ viewport: { width: 1200, height: 1000 } });
  await exerciseNarrativeVisibility(narrativePage, fixture, origin);
  await narrativePage.close();
  await fixture.stop();
  await fixture.start({ pausedSave: true });
  const pausedPage = await browser.newPage({ viewport: { width: 390, height: 720 } });
  await exercisePausedSave(pausedPage, fixture, origin);
  await pausedPage.close();
  await fixture.stop();
  await fixture.start({ longHistory: true });
  const composerPage = await browser.newPage({ viewport: { width: 360, height: 480 } });
  await exercisePauseFromComposer(composerPage, fixture, origin);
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
