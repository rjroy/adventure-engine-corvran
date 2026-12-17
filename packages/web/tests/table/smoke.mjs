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

const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const tableHeader = (page) => page.locator("header").filter({
  has: page.getByRole("heading", { name: "The Table", exact: true, level: 1 }),
});
const tableMenu = (page) => button(tableHeader(page), "Table menu");
const moreActions = (page) => button(page, "More actions");
const menuAction = (scope, name) => button(scope, name).or(scope.getByRole("menuitem", { name, exact: true }));
const modeSelector = (page) => page.getByRole("combobox", { name: "Response mode", exact: true });
const composerMessage = (page) => page.getByRole("textbox", { name: "Message", exact: true });
const turnStatus = (page, text) => tableHeader(page).getByRole("status").filter({ hasText: text });

async function openMenu(trigger) {
  await expect(trigger).toBeVisible();
  if (await trigger.getAttribute("aria-expanded") !== "true") await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
}

async function closeMenu(trigger) {
  if (await trigger.getAttribute("aria-expanded") === "true") await trigger.press("Escape");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
}

async function expectMenuPosition(trigger, side, { allowFlip = false } = {}) {
  await expect.poll(() => trigger.evaluate((button, { side, allowFlip }) => {
    const panel = document.getElementById(button.getAttribute("aria-controls") ?? "");
    if (!panel) return null;

    const anchor = button.getBoundingClientRect();
    const menu = panel.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    const horizontalOverlap = Math.min(anchor.right, menu.right) - Math.max(anchor.left, menu.left);
    const aboveGap = anchor.top - menu.bottom;
    const belowGap = menu.top - anchor.bottom;
    const near = (gap) => gap >= -1 && gap <= 24;
    const placement = near(aboveGap) ? "above" : near(belowGap) ? "below" : "detached";
    // In a short viewport, a composer high on screen may need to open down.
    // Only permit that if the same panel and gap actually need more room above.
    const flippedForSpace = allowFlip && side === "above" && placement === "below"
      && menu.height + Math.max(0, belowGap) > anchor.top + 1;

    return {
      alongsideTrigger: horizontalOverlap >= Math.min(anchor.width, menu.width) * 0.75,
      insideViewport: menu.width > 0 && menu.height > 0 && menu.left >= -1 && menu.top >= -1
        && menu.right <= clientWidth + 1 && menu.bottom <= clientHeight + 1,
      correctSide: placement === side || flippedForSpace,
      placement,
      anchor: anchor.toJSON(),
      menu: menu.toJSON(),
    };
  }, { side, allowFlip }), {
    message: `Dropdown must be adjacent to and ${side} its trigger${allowFlip ? " unless there is not enough room" : ""}`,
  }).toMatchObject({ alongsideTrigger: true, insideViewport: true, correctSide: true });
}

async function expectMoreActionsBlocked(page) {
  const more = moreActions(page);
  await expect(more).toBeVisible();
  if (await more.isEnabled()) {
    await openMenu(more);
    for (const name of ["Wait", "Continue"]) await expect(menuAction(page, name)).toBeDisabled();
    await closeMenu(more);
  }
}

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
    replayDelivery: (id) => call("replayDelivery", id),
    finishAction: () => call("finishAction"),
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
  async function expectPlayerEntry(text, label) {
    await expect(line(text)).toHaveCount(1);
    const entry = transcript.getByRole("listitem").filter({ has: page.getByText(text, { exact: true }) });
    await expect(entry.getByText(label, { exact: true })).toBeVisible();
    await expect(entry.getByText("Scene", { exact: true })).toHaveCount(0);
    await expect(entry.locator("a, img")).toHaveCount(0);
  }

  const message = composerMessage(page);
  const send = button(page, "Submit");
  const selector = modeSelector(page);
  const header = tableHeader(page);
  const menu = tableMenu(page);
  const more = moreActions(page);
  const playback = (name) => menuAction(header, name);
  const instructions = page.getByText(/How do you respond\?|A question does not attempt an action|The Game Master decides (?:who hears|what happens)|Wait yields your turn|Continue lets the scene play out/);
  async function playbackControl(name) {
    await openMenu(menu);
    await expect(playback(name)).toBeEnabled();
    return playback(name);
  }
  const keys = new Set();
  async function submit(clickOrPress, intent, revision = 4) {
    const count = (await fixture.inspect()).commands.length;
    const [response] = await Promise.all([playerResponse("commands"), clickOrPress()]);
    const receipt = await readPlayerResponse(response, 202);
    const { commands } = await fixture.inspect();
    const command = commands[count];
    assert.deepEqual(command, { key: receipt.key, expectedRevision: revision, intent });
    const requestId = ["ask_gm", "say", "perform_action"].includes(intent.kind) ? `request-${command.key}` : undefined;
    assert.deepEqual(receipt, { version: 1, key: command.key, status: "accepted", ...(requestId ? { requestId } : {}) });
    assert.ok(command.key && !keys.has(command.key), "Each new intent needs its own idempotency key");
    keys.add(command.key);
    assert.equal(commands.length, count + 1, "One gesture must submit exactly one command");
    return receipt;
  }
  async function compose(mode, text, kind, keyboard = false) {
    await selector.selectOption({ label: mode });
    await expect(instructions).toHaveCount(0);
    await message.fill(text);
    return submit(() => keyboard ? send.press("Enter") : send.click(), { kind, text });
  }
  async function expectTurnBlocked() {
    // An empty composer is normally disabled too. Try a nonempty draft when
    // the UI permits editing so that emptiness cannot satisfy the assertion.
    if (await message.isEditable()) await message.fill("Try to act without the floor");
    await expect(send).toBeDisabled();
  }
  async function expectTurnReady() {
    await expect(turnStatus(page, /^Your turn$/)).toBeVisible();
    await openMenu(more);
    await expect(menuAction(page, "Wait")).toBeEnabled();
    await expect(menuAction(page, "Continue")).toBeEnabled();
    await closeMenu(more);
  }

  await expect(line(scene.intro)).toBeVisible();
  await expect.poll(async () => (await fixture.inspect()).views[0]?.after).toBe("1");
  await expect(turnStatus(page, /^Your turn$/)).toBeVisible();
  await expect(selector).toBeVisible();
  await expect(selector.locator("option")).toHaveText(["Ask", "Say", "Act"]);
  await expect(message).toBeEditable();
  await expect(send).toBeVisible();
  await expect(more).toBeVisible();
  await expect(menuAction(page, "Wait")).toBeHidden();
  await expect(menuAction(page, "Continue")).toBeHidden();
  await expect(instructions).toHaveCount(0);
  await openMenu(menu);
  await expectMenuPosition(menu, "below");
  await closeMenu(menu);
  await openMenu(more);
  await expectMenuPosition(more, "above");
  await closeMenu(more);
  const ask = await compose("Ask", scene.question, "ask_gm", true);
  await expectPlayerEntry(scene.question, "Ask GM · Private");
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
  await expectPlayerEntry(scene.question, "Ask GM · Private");
  await expectTurnBlocked();
  await expectMoreActionsBlocked(page);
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
  await expect(button(page, "Reconnect now")).toBeVisible();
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
  const resumeAfterRestart = await playbackControl("Resume");
  await submit(() => resumeAfterRestart.click(), { kind: "resume" });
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

  const say = await compose("Say", scene.speech, "say");
  await expectPlayerEntry(scene.speech, "Kael");
  await expect(line(scene.reply)).toBeVisible();
  // A newer cursor carrying the same delivery ID must advance the stream without
  // appending a second speech entry. The following action exercises that cursor.
  const snapshotReads = ({ requests }) => requests.filter((route) => route === "GET /player/snapshot").length;
  const readsBeforeReplay = snapshotReads(await fixture.inspect());
  const replayCursor = await fixture.replayDelivery(`intent-${say.key}`);
  await expect.poll(() => frames.some(({ eventId, data }) =>
    eventId === String(replayCursor) && JSON.parse(data).delivery?.id === `intent-${say.key}`,
  )).toBe(true);
  const act = await compose("Act", scene.action, "perform_action");
  await expectPlayerEntry(scene.action, /^(?:Kael · )?Action$/);
  await expectPlayerEntry(scene.speech, "Kael");
  await expect(line(scene.consequence)).toHaveCount(1);
  assert.equal(snapshotReads(await fixture.inspect()), readsBeforeReplay, "A replay must not force a snapshot reload");
  assert.equal((await fixture.inspect()).letterTaken, true);

  const note = page.getByRole("textbox", { name: /journal|note/i });
  const openJournal = async () => {
    if (!(await note.isVisible())) {
      await openMenu(menu);
      await menuAction(header, "Private journal").click();
    }
  };
  await openJournal();
  const journal = page.getByRole("complementary", { name: "Private journal" });
  for (const text of [scene.question, scene.speech, scene.action]) await expect(journal).not.toContainText(text);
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
  assert.deepEqual(refreshed.memory, [scene.journal, scene.note]);
  const authored = [
    { id: `intent-${ask.key}`, kind: "ask_gm", text: scene.question, request: ask.requestId, private: true },
    { id: `intent-${say.key}`, kind: "say", text: scene.speech, request: say.requestId, speaker: "Kael" },
    { id: `intent-${act.key}`, kind: "perform_action", text: scene.action, request: act.requestId },
  ];
  assert.deepEqual(refreshed.transcript.filter(({ kind }) => authored.some((entry) => entry.kind === kind)), authored);
  await expectPlayerEntry(scene.question, "Ask GM · Private");
  await expectPlayerEntry(scene.speech, "Kael");
  await expectPlayerEntry(scene.action, /^(?:Kael · )?Action$/);
  await expect(line(scene.consequence)).toHaveCount(1);
  await openJournal();
  await expect(page.getByText(scene.note, { exact: true })).toBeVisible();
  await expect(transcript).not.toContainText(scene.note);
  await button(page, "Close journal").click();
  await expect(note).toBeHidden();
  await expect(menu).toBeFocused();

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
  const pause = playback("Pause");
  const resume = playback("Resume");
  await playbackControl("Pause");
  await submit(() => pause.click(), { kind: "pause" }, 5);
  await playbackControl("Resume");
  await expectTurnBlocked();
  await submit(() => resume.click(), { kind: "resume" }, 5);
  await expectTurnReady();
  await fixture.pause(scene.budgetPause);
  await expect(page.getByText(scene.budgetPause, { exact: true })).toBeVisible();
  await openMenu(menu);
  await expect(resume, "WEB-01: a later automatic pause must allow another Resume").toBeEnabled();
  await expectTurnBlocked();
  await submit(() => resume.click(), { kind: "resume" }, 5);
  await expectTurnReady();
  await expect(page.getByText(scene.budgetPause, { exact: true })).toHaveCount(0);

  // Exercise the snapshot-only path: neither the completed Resume nor the
  // automatic pause is delivered by SSE before recovery.
  await playbackControl("Pause");
  await submit(() => pause.click(), { kind: "pause" }, 5);
  await playbackControl("Resume");
  const beforeOfflineResume = await fixture.inspect();
  const offlineDocument = await page.evaluate(() => (window.tableSmokeDocument = crypto.randomUUID()));
  await fixture.repauseNextResume();
  const unavailableEvents = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/player/events" && response.status() >= 500,
  { timeout: 15_000 });
  const fallbackSnapshot = playerResponse("snapshot");
  void unavailableEvents.catch(() => {});
  void fallbackSnapshot.catch(() => {});
  await submit(() => resume.click(), { kind: "resume" }, 5);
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
  await openMenu(menu);
  await expect(resume, "Resume must allow a new command after snapshot-only recovery").toBeEnabled();
  await submit(() => resume.click(), { kind: "resume" }, 5);
  await expectTurnReady();
  assert.equal((await fixture.inspect()).commands.length, beforeOfflineResume.commands.length + 2);

  // Rules are delivered on the player snapshot, not by opening a raw file.
  await fixture.offerRules();
  const rulesSnapshot = playerResponse("snapshot");
  await page.reload({ waitUntil: "domcontentloaded" });
  assert.deepEqual((await readPlayerResponse(await rulesSnapshot, 200)).rules, playerRules);
  const rulesControl = button(page, "Rules").or(page.locator("summary").filter({ hasText: /^Rules$/ }));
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
  await expect(playback("Use GM response")).toBeHidden();
  const useGmResponse = await playbackControl("Use GM response");
  await submit(() => useGmResponse.press("Enter"), { kind: "skip_narration", narrationId }, 5);
  await expectTurnReady();

  const draft = "Keep this draft without sending it.";
  await message.fill(draft);
  for (const [label, kind, delivery] of [["Wait", "wait", scene.waited], ["Continue", "continue", scene.continued]]) {
    await openMenu(more);
    await submit(() => menuAction(page, label).click(), { kind }, 5);
    await expect(line(delivery)).toBeVisible();
    await expect(message).toHaveValue(draft);
    await expectTurnReady();
  }

  await playbackControl("Pause");
  await expect(useGmResponse).toHaveCount(0);
  await submit(() => pause.click(), { kind: "pause" }, 5);
  await playbackControl("Resume");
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
  const menu = tableMenu(page);
  const resume = menuAction(tableHeader(page), "Resume");
  const snapshotUrl = `${origin}/api/player/snapshot`;

  await page.goto(`${origin}/table`, { waitUntil: "domcontentloaded" });
  await expect.poll(async () => (await fixture.inspect()).views[0]?.after).toBe("16");
  await oldest.scrollIntoViewIfNeeded();
  await expect(oldest).toBeInViewport({ ratio: 0.9 });

  assert.equal(await fixture.observe(), 17);
  await expect(line(longScene.passiveObservation).first()).toBeAttached();
  await expect(oldest, "A passive observation must not interrupt reading earlier history")
    .toBeInViewport({ ratio: 0.9 });

  await modeSelector(page).selectOption({ label: "Act" });
  await composerMessage(page).fill(longScene.action);
  await expect(oldest).toBeInViewport({ ratio: 0.9 });
  const [receipt] = await Promise.all([
    page.waitForResponse(`${origin}/api/player/commands`, { timeout: 15_000 }),
    button(page, "Submit").click(),
  ]);
  const accepted = await readPlayerResponse(receipt, 202);
  assert.deepEqual(receipt.request().postDataJSON().intent, { kind: "perform_action", text: longScene.action });
  await expect(composerMessage(page)).toHaveValue("");
  await expect(line(longScene.action)).toBeAttached();
  await expect(consequence).toHaveCount(0);
  const resolving = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.equal(resolving.transcript.at(-1).request, accepted.requestId);
  await expect(oldest, "A matching player entry must not reveal the current turn before its result")
    .toBeInViewport({ ratio: 0.9 });

  await fixture.finishAction();
  await expect(line(scene.budgetPause)).toBeVisible();

  const committed = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.equal(committed.cursor, 21);
  assert.equal(committed.floor, "paused");
  assert.equal(committed.pending, true);
  assert.deepEqual(committed.transcript.at(-1), {
    id: "stairwell", kind: "observation", text: longScene.consequence,
  });
  await expectReadableInView(consequence, "Act’s observation must be readable when the next state pauses the Table");
  await openMenu(menu);
  await expect(resume).toBeEnabled();
  await closeMenu(menu);

  await oldest.scrollIntoViewIfNeeded();
  await expect(oldest, "Earlier history must still be readable after Act").toBeInViewport({ ratio: 0.9 });

  // Reopen from earlier history so a remembered bottom scroll cannot satisfy the check.
  const [reopened] = await Promise.all([
    page.waitForResponse(snapshotUrl, { timeout: 15_000 }),
    page.reload({ waitUntil: "domcontentloaded" }),
  ]);
  assert.equal((await readPlayerResponse(reopened, 200)).cursor, committed.cursor);
  await expectReadableInView(consequence, "Reopening the paused Table must show the latest observation");
  await openMenu(menu);
  await expect(resume).toBeEnabled();
}

async function exercisePausedSave(page, fixture, origin) {
  const snapshotUrl = `${origin}/api/player/snapshot`;
  const text = (value) => page.getByText(value, { exact: true });
  const latest = text(longScene.history.at(-1));
  const paused = turnStatus(page, /\bpaused\b/i);
  const resuming = turnStatus(page, /^(?:(?:the table is )?(?:resuming|retrying)|resume requested|scene resolving)\b/i);
  const menu = tableMenu(page);
  const resume = menuAction(tableHeader(page), "Resume");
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
    await expectReadableInView(paused, `${stage}: paused state must be apparent without scrolling`);
    await expectReadableInView(text(reason), `${stage}: explain how to retry`);
    await expect(menu).toBeInViewport({ ratio: 0.9 });
    await expectPublicHistory(stage);
    await expectMoreActionsBlocked(page);
    await openMenu(menu);
    await expect(resume).toBeEnabled();
    await expect(resume).toBeInViewport({ ratio: 0.9 });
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
    await expectPublicHistory("Retry in progress");
    await expectMoreActionsBlocked(page);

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
  const menu = tableMenu(page);
  const header = tableHeader(page);
  const pause = menuAction(header, "Pause");
  const resume = menuAction(header, "Resume");
  const send = button(page, "Submit");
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
  await openMenu(menu);
  await expectMenuPosition(menu, "below");
  await expect(pause, "UI-01: playback controls belong to the Table menu in the header").toBeEnabled();
  await closeMenu(menu);
  await modeSelector(page).selectOption({ label: "Ask" });
  await composerMessage(page).fill(question);
  await send.evaluate((button) => button.scrollIntoView({ block: "center" }));
  await expect(send).toBeInViewport({ ratio: 0.9 });
  const more = moreActions(page);
  await openMenu(more);
  await expectMenuPosition(more, "above", { allowFlip: true });
  await closeMenu(more);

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
  await expectReadableInView(turnStatus(page, /\bpaused\b/i),
    "UI-01: show the pause, not just an accepted receipt, after submitting from the composer");
  await expectReadableInView(page.getByText(scene.transientPause, { exact: true }),
    "UI-01: retry guidance must be readable without scrolling");
  await expectReadableInView(menu, "UI-01: the Table menu must be in view without scrolling");
  await expect(entries).toHaveCount(initial.transcript.length + 1);
  await expect(entries.last()).toContainText(question);

  const paused = await readPlayerResponse(await page.request.get(snapshotUrl), 200);
  assert.equal(paused.floor, "paused");
  assert.deepEqual(paused.transcript.slice(0, -1), initial.transcript);
  assert.equal(paused.transcript.at(-1).kind, "ask_gm");
  assert.equal(paused.transcript.at(-1).text, question);
  assert.equal(paused.transcript.at(-1).private, true);
  await openMenu(menu);
  await expect(resume).toBeEnabled();
  await expectReadableInView(resume, "UI-01: Resume must be in view after opening the Table menu");
  console.log("UI-01: the provider pause and Table menu were visible after submitting from the mobile composer.");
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
    },
  });
  await waitForNext(origin, child);
  browser = await chromium.launch({ executablePath: process.env.TABLE_CHROMIUM || "/usr/bin/chromium" });
  const context = await browser.newContext();
  const page = await context.newPage();
  await exerciseTable(page, fixture, firstPid, origin, socket);
  await page.close();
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
