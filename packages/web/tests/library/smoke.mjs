import assert from "node:assert/strict";
import {
  action, actionResult, artVersion, createdId, firstMessage, firstReply,
  latestScene, layoutAdventure, layoutTranscript,
  playerLine, redrawAnswer, saved, secondMessage, secondReply, suggestion, systems, unfinishedTurn, untitledTurn, uuid,
} from "./fixture.mjs";
import { expect, withLibraryBrowser } from "./harness.mjs";

const mobile = { viewport: { width: 390, height: 740 }, isMobile: true, hasTouch: true };
const heading = (scope, name) => scope.getByRole("heading", { name, exact: true });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const text = (scope, name) => scope.getByRole("textbox", { name, exact: true });
const artOptIn = (scope) => scope.getByRole("checkbox", { name: /art|background/i });
const tableHeader = (page) => page.locator("header").filter({ has: heading(page, "The Table") });
const tableMenu = (page) => button(tableHeader(page), "Table menu");
const tableAction = (page, name) => {
  const header = tableHeader(page);
  return control(header, name).or(header.getByRole("menuitem", { name, exact: true }));
};
const redrawScene = (page) => tableAction(page, "Redraw scene");
const responseMode = (page) => page.getByRole("combobox", { name: "Response mode", exact: true });

async function openTableMenu(page) {
  const menu = tableMenu(page);
  await expect(menu).toBeVisible();
  if (await menu.getAttribute("aria-expanded") !== "true") await menu.click();
  await expect(menu).toHaveAttribute("aria-expanded", "true");
}

async function closeTableMenu(page) {
  const menu = tableMenu(page);
  await menu.press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");
}

function artworkImage(page, adventure, scope = page) {
  const path = `/api/library?${new URLSearchParams({ art: adventure.id, version: artVersion })}`;
  const url = new URL(path, page.url()).href;
  return scope.locator(`img:is([src="${path}"], [src="${url}"])`);
}

function control(scope, name) {
  return button(scope, name).or(scope.getByRole("link", { name, exact: true }));
}

function entry(page, title, actionName) {
  // Choose the smallest semantic entry with both the title and the action,
  // so multiple saved adventures can have identical Continue labels.
  return page.locator("article, li, section, [role=group]")
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: control(page, actionName) })
    .last();
}

async function loadLibrary(page, origin) {
  const response = await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200, "GET / must serve the adventure library");
  await expect(page.getByRole("heading", { name: /library/i, level: 1 })).toBeVisible();
}

async function noHorizontalOverflow(page, stage) {
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth,
  ), { message: `${stage} should fit the mobile viewport` }).toBeLessThanOrEqual(1);
}

async function openAdventure(page, fixture, adventure) {
  const start = fixture.mutations.length;
  await control(entry(page, adventure.title, /^(continue|play|open)$/i), /^(continue|play|open)$/i).click();
  await page.waitForURL((url) => url.pathname === "/table" && url.searchParams.get("adventure") === adventure.id);
  const selection = new URL(page.url()).searchParams.get("selection");
  assert.match(selection ?? "", uuid);
  assert.equal(selection, fixture.selection, "Continue must use the selection returned by open");
  assert.deepEqual(fixture.mutations.slice(start), [{ kind: "open", id: adventure.id }]);
  await expect(heading(page, "The Table")).toBeVisible();
  await expect(page.getByText(playerLine(adventure.title), { exact: true })).toBeVisible();
  await expect.poll(() => fixture.playerRequests
    .filter((request) => request.selection === selection)
    .map(({ path, adventure, after }) => ({ path, adventure, after })),
  { message: "Snapshot and event feed must reach the socket with the selected adventure and cursor" }).toEqual([
    { path: "/player/snapshot", adventure: adventure.id, after: null },
    { path: "/player/events", adventure: adventure.id, after: "1" },
  ]);
  return selection;
}

async function playTurn(page, fixture, adventure, selection, beforeResult) {
  await responseMode(page).selectOption({ label: "Act" });
  await text(page, "Message").fill(action);
  const [response] = await Promise.all([
    page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/player/commands"),
    button(page, "Submit").click(),
  ]);
  assert.equal(response.status(), 202);
  const url = new URL(response.url());
  assert.equal(url.searchParams.get("adventure"), adventure.id);
  assert.equal(url.searchParams.get("selection"), selection);
  assert.deepEqual(fixture.playerRequests.at(-1), {
    path: "/player/commands", adventure: adventure.id, selection, after: null,
  });
  await beforeResult?.();
  await expect(page.getByRole("region", { name: /transcript/i }).getByText(actionResult, { exact: true })).toBeVisible();
}

async function continueAndReload({ page, origin, fixture }) {
  await loadLibrary(page, origin);
  await expect(heading(page, saved.title)).toBeVisible();
  assert.deepEqual(fixture.mutations, [], "Visiting the library must not start a mutation");
  const [library, selection] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname === "/api/library" && !url.search && response.request().method() === "GET";
    }),
    openAdventure(page, fixture, saved),
  ]);
  const { adventures } = await library.json();
  assert.equal(adventures.find(({ id }) => id === saved.id)?.art.enabled, false);
  await openTableMenu(page);
  await expect(redrawScene(page)).toBeHidden();
  await closeTableMenu(page);

  const count = fixture.playerRequests.length;
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText(playerLine(saved.title), { exact: true })).toBeVisible();
  assert.equal(new URL(page.url()).searchParams.get("selection"), selection);
  await expect.poll(() => fixture.playerRequests.slice(count).some(
    (request) => request.path === "/player/snapshot" && request.selection === selection,
  )).toBe(true);
  assert.deepEqual(fixture.mutations, [{ kind: "open", id: saved.id }], "Reload must not reopen the adventure");

  assert.deepEqual(fixture.images, [], "Playing with art disabled must not request a background");
}

async function talk(page, message, reply) {
  await text(page, /message|your idea|reply/i).fill(message);
  await button(page, /^(send|send message|send reply)$/i).click();
  await expect(page.getByText(reply, { exact: true })).toBeVisible();
}

async function beginDraft(page, origin, fixture) {
  await loadLibrary(page, origin);
  await noHorizontalOverflow(page, "Library");
  const before = fixture.mutations.length;
  await control(page, /^(new adventure|start an adventure|start session zero)$/i).click();
  await expect(page.getByRole("heading", { name: /session zero|choose a system/i })).toBeVisible();
  for (const { name } of systems) await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  assert.equal(fixture.mutations.length, before, "Opening the picker must not start a draft or chat");

  const name = /Daggerheart/i;
  await button(page, name).or(page.getByRole("radio", { name })).click();
  const begin = button(page, /^(start|begin|start session zero|begin session zero|continue)$/i);
  if (!(await text(page, /message|your idea|reply/i).isVisible()) && await begin.isVisible()) await begin.click();
  await expect(text(page, /message|your idea|reply/i)).toBeEditable();
  assert.deepEqual(fixture.mutations.slice(before), [{ kind: "begin", system: "daggerheart" }],
    "The chosen system starts one draft without automatically sending a message");
}

async function startDraft(page, origin, fixture) {
  await beginDraft(page, origin, fixture);
  await talk(page, firstMessage, firstReply);
  await noHorizontalOverflow(page, "Session Zero");
}

async function reviewAnUntitledDraft(page, origin, fixture) {
  await beginDraft(page, origin, fixture);
  await talk(page, unfinishedTurn.message, unfinishedTurn.reply);
  const guidance = page.getByText(/\bready to review\b/i);
  await expect(guidance).toBeHidden();
  const start = fixture.mutations.length;
  await talk(page, untitledTurn.message, untitledTurn.reply);
  await expect(guidance).toBeVisible();
  await text(page, "Message").fill("What do the bells mean?");
  await expect(button(page, "Send")).toBeEnabled();

  await button(page, "Review draft").click();
  await expect(heading(page, "Review your adventure")).toBeVisible();
  await expect(text(page, "Adventure title")).toHaveValue("");
  await expect(text(page, "Character name")).toHaveValue(untitledTurn.details.character);
  await expect(text(page, "Character sheet")).toHaveValue(untitledTurn.details.sheet);
  await expect(text(page, "World")).toHaveValue(untitledTurn.details.world);
  await expect(artOptIn(page)).not.toBeChecked();
  await button(page, "Back to conversation").click();
  await expect(guidance).toBeVisible();
  assert.deepEqual(fixture.mutations.slice(start).map(({ kind }) => kind), ["chat"],
    "Reaching readiness and opening review must not send more chat turns or create an adventure");
}

async function resumeReviewAndCreate(page, origin, fixture) {
  // A fresh browser context cannot recover this transcript from browser storage.
  await loadLibrary(page, origin);
  const resume = control(page, /^(resume|continue) (session zero|draft)$/i);
  if (!(await text(page, /message|your idea|reply/i).isVisible())) await resume.click();
  await expect(page.getByText(firstMessage, { exact: true })).toBeVisible();
  await expect(page.getByText(firstReply, { exact: true })).toBeVisible();
  await talk(page, secondMessage, secondReply);

  const titleInput = text(page, /^(adventure )?title$/i);
  if (!(await titleInput.isVisible())) await button(page, /^review( draft| adventure| & create)?$/i).click();
  const edits = {
    title: "The Bells of the Salt Road", character: "Iona Vale", sheet: "An apprentice carrying a waxed ledger.",
    world: "The salt market opens only at the low tide.", artStyle: "Blue ink and warm copper",
  };
  const character = text(page, /^character( name)?$/i);
  const sheet = text(page, /^(character )?sheet$/i);
  const world = text(page, /^world( setup| premise)?$/i);
  await expect(titleInput).toHaveValue(suggestion.title);
  await expect(character).toHaveValue(suggestion.character);
  await expect(sheet).toHaveValue(suggestion.sheet);
  await expect(world).toHaveValue(suggestion.world);
  await titleInput.fill(edits.title);
  await character.fill(edits.character);
  await sheet.fill(edits.sheet);
  await world.fill(edits.world);
  await expect(artOptIn(page)).not.toBeChecked();
  await artOptIn(page).check();
  await text(page, /^(art|artwork|background) style$/i).fill(edits.artStyle);
  await noHorizontalOverflow(page, "Draft review");

  const stage = fixture.mutations.filter(({ kind }) => ["begin", "chat", "create", "art"].includes(kind));
  const [begin, first, second] = stage;
  assert.deepEqual(stage.map(({ kind }) => kind), ["begin", "chat", "chat"],
    "Chat, review, edits, and opting in must not create an adventure or queue artwork");
  assert.equal(begin.system, "daggerheart");
  assert.equal(first.message, firstMessage);
  assert.equal(second.message, secondMessage);
  assert.equal(first.id, second.id, "The resumed chat must use the same saved draft");
  assert.equal(second.revision, first.revision + 1, "The resumed chat must use the persisted revision");
  assert.notEqual(first.key, second.key);

  await button(page, /^create( adventure)?$/i).click();
  await expect(heading(page, edits.title)).toBeVisible();
  const committed = fixture.mutations.filter(({ kind }) => kind === "create");
  assert.deepEqual(committed, [{
    kind: "create", id: second.id, revision: second.revision + 1, ...edits, artEnabled: true,
  }], "Only Create saves the edited draft with the chosen opt-in");
  return { id: createdId, title: edits.title };
}

async function playWhileArtIsPending(page, origin, fixture, adventure) {
  const card = entry(page, adventure.title, /^(continue|play|open)$/i);
  await expect(card.getByText(/pending|generating|queued|painting|preparing/i)).toBeVisible();
  assert.deepEqual(fixture.images, [], "Pending art must leave the placeholder in place");
  const selection = await openAdventure(page, fixture, adventure);
  await openTableMenu(page);
  await expect(redrawScene(page)).toBeVisible();
  await expect(redrawScene(page)).toBeDisabled();
  await closeTableMenu(page);
  await playTurn(page, fixture, adventure, selection);
  assert.deepEqual(fixture.images, [], "Pending art must not block play or be fetched before it is ready");

  fixture.finishArt(adventure.id);
  await loadLibrary(page, origin);
  await expect(artworkImage(page, adventure, card)).toHaveAttribute("data-loaded", "true");
  await expect(card.getByText("Artwork ready", { exact: true })).toBeHidden();
  await expect.poll(() => fixture.images.some(({ id, version }) => id === adventure.id && version === artVersion),
    { message: "The browser must request the known ready background and its version" }).toBe(true);
  await noHorizontalOverflow(page, "Library with ready artwork");
}

async function compactLibraryRows(page, origin, fixture, adventure) {
  await loadLibrary(page, origin);
  const collection = page.getByRole("region", { name: "Saved adventures" });
  const entries = collection.getByRole("listitem");
  const books = [layoutAdventure, adventure].map((book) => ({
    book, row: entries.filter({ has: heading(page, book.title) }),
  }));
  for (const { book, row } of books) {
    await expect(row).toHaveCount(1);
    const title = heading(row, book.title);
    const cover = artworkImage(page, book, row);
    await expect(title).toBeVisible();
    await expect(cover).toHaveAttribute("data-loaded", "true");
    await expect(button(row, "Continue")).toBeEnabled();
    const settings = button(row, "Artwork settings");
    await expect(settings).toBeEnabled();
    await expect(settings.locator("svg")).toBeVisible();
    await expect(settings).toHaveText("", { useInnerText: true });
    await expect.poll(async () => (await row.boundingBox())?.height ?? Infinity,
      { message: `${book.title} should fit in a compact book entry` }).toBeLessThanOrEqual(240);
    const [imageBox, titleBox] = await Promise.all([cover.boundingBox(), title.boundingBox()]);
    assert.ok(imageBox && titleBox && imageBox.y + imageBox.height <= titleBox.y + 1,
      `${book.title} should place its cover above its title`);
  }
  if (page.viewportSize().width === 1366) {
    const [first, second] = await Promise.all(books.map(({ row }) => row.boundingBox()));
    assert.ok(first && second && Math.abs(first.y - second.y) <= 1
      && (first.x + first.width <= second.x + 1 || second.x + second.width <= first.x + 1),
      `${layoutAdventure.title} and ${adventure.title} should share a desktop row`);
  }
  const [{ row }] = books;
  await expect(row).toContainText(layoutAdventure.character);
  await expect(row).toContainText("d20");
  await expect(row.locator("time")).toHaveAttribute("datetime", layoutAdventure.lastPlayed);
  await expect(row.getByText("Artwork ready", { exact: true })).toBeHidden();
  await noHorizontalOverflow(page, "Library with multiple saved adventures");

  const count = fixture.mutations.length;
  await button(row, "Artwork settings").press("Enter");
  await expect(heading(page, "Artwork settings")).toBeVisible();
  await expect(page.getByText(layoutAdventure.title, { exact: true })).toBeVisible();
  await expect(artOptIn(page)).toBeChecked();
  assert.equal(fixture.mutations.length, count, "Opening artwork settings must not save changes");
  await button(page, "Library").click();
  await expect(collection).toBeVisible();
}

async function sceneAndComposerInView(page, origin, fixture) {
  await loadLibrary(page, origin);
  await openAdventure(page, fixture, layoutAdventure);
  const header = tableHeader(page);
  const menu = tableMenu(page);
  const turn = header.getByRole("status").filter({ hasText: /^Your turn$/ });
  const menuActions = ["Library", "Private journal", "Pause", "Redraw scene"];
  await expect(menu).toBeInViewport({ ratio: 0.9 });
  await expect(turn).toBeInViewport({ ratio: 0.9 });
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  for (const name of menuActions) await expect(tableAction(page, name)).toBeHidden();

  const artwork = artworkImage(page, layoutAdventure);
  await expect(artwork).toHaveAttribute("data-loaded", "true");
  await expect(page.getByText("Artwork ready", { exact: true })).toBeHidden();

  const transcript = page.getByRole("region", { name: /transcript/i });
  await expect(transcript.getByRole("listitem")).toHaveCount(layoutTranscript.length);
  const scene = transcript.getByText(latestScene, { exact: true });
  const message = text(page, "Message");
  const submit = button(page, "Submit");
  const mode = responseMode(page);
  const more = button(page, "More actions");
  const parts = [artwork, scene, message, submit, mode, more];
  for (const part of parts) await expect(part).toBeVisible();
  await expect(message).toBeEditable();
  const content = parts.reduce((combined, part) => combined.or(part));
  await expect(content).toHaveCount(parts.length);
  const { width, height } = page.viewportSize();
  // Observe all parts in the same viewport sample without scrolling any of
  // them into view. IntersectionObserver also accounts for transcript clipping.
  await expect.poll(() => content.evaluateAll((nodes, count) => new Promise((resolve) => {
    if (nodes.length !== count) return resolve(null);
    const ratios = new Map();
    const observer = new IntersectionObserver((entries) => {
      for (const { target, intersectionRatio } of entries) ratios.set(target, intersectionRatio);
      if (ratios.size === nodes.length) {
        observer.disconnect();
        const image = nodes.find((node) => node instanceof HTMLImageElement);
        resolve({
          artwork: ratios.get(image),
          storyAndComposerVisible: nodes.filter((node) => node !== image).every((node) => ratios.get(node) >= 0.9),
        });
      }
    });
    for (const node of nodes) observer.observe(node);
  }), parts.length), {
    message: `Artwork must be fully visible alongside the latest scene and composer at ${width}×${height}`,
  }).toEqual({ artwork: 1, storyAndComposerVisible: true });

  const [submitBox, moreBox] = await Promise.all([submit.boundingBox(), more.boundingBox()]);
  assert.ok(submitBox && moreBox, "Submit and More actions need visible bounds");
  const horizontalGap = Math.max(submitBox.x, moreBox.x) - Math.min(submitBox.x + submitBox.width, moreBox.x + moreBox.width);
  const verticalOverlap = Math.min(submitBox.y + submitBox.height, moreBox.y + moreBox.height) - Math.max(submitBox.y, moreBox.y);
  assert.ok(verticalOverlap > 0 && horizontalGap >= 0 && horizontalGap <= 24, "More actions must sit next to Submit");

  await menu.press("Enter");
  await expect(menu).toHaveAttribute("aria-expanded", "true");
  await expect(turn).toBeInViewport({ ratio: 0.9 });
  await expect(tableAction(page, "Library")).toBeInViewport({ ratio: 0.9 });
  await expect(tableAction(page, "Library")).toHaveAttribute("href", "/");
  for (const name of menuActions.slice(1)) {
    await expect(tableAction(page, name)).toBeEnabled();
    await expect(tableAction(page, name)).toBeInViewport({ ratio: 0.9 });
  }
  await tableAction(page, "Pause").press("Escape");
  await expect(menu).toHaveAttribute("aria-expanded", "false");
  await expect(menu).toBeFocused();
  for (const name of menuActions) await expect(tableAction(page, name)).toBeHidden();
}

async function pausedNarrationHeaderDoesNotOverlap(page, fixture) {
  fixture.pauseForNarration();
  const title = heading(page, "The Table");
  const header = tableHeader(page);
  const menu = tableMenu(page);
  const fallback = tableAction(page, "Use GM response");
  await expect(header.getByRole("status").filter({ hasText: /\bpaused\b/i })).toBeInViewport();
  await expect(fallback).toBeHidden();
  await expect(artworkImage(page, layoutAdventure)).toHaveAttribute("data-loaded", "true");
  await expect(title).toBeInViewport();
  await expect(menu).toBeInViewport();

  await expect.poll(() => title.or(menu).evaluateAll((nodes) => {
    const heading = nodes.find((node) => node.tagName === "H1");
    const menu = nodes.find((node) => node.tagName === "BUTTON");
    if (!heading || !menu) return Infinity;
    const menuRect = menu.getBoundingClientRect();
    // Use the title text bounds, including text spilling outside its grid cell.
    const titleText = document.createRange();
    titleText.selectNodeContents(heading);
    return Math.max(0, ...Array.from(titleText.getClientRects(), (line) =>
      line.top < menuRect.bottom && menuRect.top < line.bottom
        ? Math.min(line.right, menuRect.right) - Math.max(line.left, menuRect.left)
        : 0));
  }), { message: "The Table title must not overlap the Table menu at 667×375 during a narration pause" }).toBe(0);
  await openTableMenu(page);
  await expect(fallback).toBeEnabled();
  await expect(fallback).toBeInViewport();
  await expect(tableAction(page, "Resume")).toBeEnabled();
  await expect(redrawScene(page)).toBeDisabled();
  await closeTableMenu(page);
}

async function redrawWhileSceneArtIsPending(page, origin, fixture, adventure) {
  const selection = await openAdventure(page, fixture, adventure);
  const redraw = redrawScene(page);
  await expect(artworkImage(page, adventure)).toHaveAttribute("data-loaded", "true");
  await openTableMenu(page);
  await expect(redraw).toBeEnabled();
  await closeTableMenu(page);

  const releaseIndex = fixture.holdLibraryIndex();
  const releaseAction = fixture.holdActionResult();
  try {
    await playTurn(page, fixture, adventure, selection, async () => {
      const transcript = page.getByRole("region", { name: /transcript/i });
      await expect(transcript.getByText(action, { exact: true })).toBeVisible();
      await expect(transcript.getByText(actionResult, { exact: true })).toHaveCount(0);
      await expect(page.getByText("Checking artwork…", { exact: true }),
        "A player action on its own must not invalidate the current artwork").toHaveCount(0);
      releaseAction();
    });
    const more = button(page, "More actions");
    await expect(more).toBeEnabled();
    await more.click();
    await expect(button(page, "Wait").or(page.getByRole("menuitem", { name: "Wait", exact: true }))).toBeEnabled();
    await more.press("Escape");
    // No refresh or poll can have received the new art status yet.
    await openTableMenu(page);
    assert.equal(await redraw.isDisabled(), true,
      "Redraw must already be disabled when a normal turn yields the floor, before artwork status arrives");
  } finally {
    releaseAction();
    releaseIndex();
  }

  await expect(page.getByText("Artwork pending", { exact: true })).toBeVisible();
  await openTableMenu(page);
  await expect(redraw).toBeDisabled();
  await closeTableMenu(page);
  fixture.finishArt(adventure.id);
  await loadLibrary(page, origin);
}

async function redrawCurrentScene(page, fixture, adventure) {
  const selection = await openAdventure(page, fixture, adventure);
  const redraw = redrawScene(page);
  const mode = responseMode(page);
  const message = text(page, "Message");
  const draft = "I ask the market keeper to read the waxed ledger.";
  const background = artworkImage(page, adventure);
  const transcript = page.getByRole("region", { name: /transcript/i });
  const replies = transcript.getByText(redrawAnswer, { exact: true });
  const commandCount = () => fixture.playerRequests.filter(
    (request) => request.path === "/player/commands" && request.selection === selection,
  ).length;
  const start = fixture.redraws.length;
  const libraryMutations = fixture.mutations.length;

  await expect(background).toHaveAttribute("data-loaded", "true");
  await mode.selectOption({ label: "Act" });
  await message.fill(draft);
  await expect(button(page, "Submit")).toBeEnabled();
  assert.equal(commandCount(), 0, "Opening the Table and composing must not request a redraw");

  async function requestRedraw(attempt) {
    await openTableMenu(page);
    await expect(redraw).toBeEnabled();
    await redraw.click();
    await expect.poll(() => fixture.redraws.length - start).toBe(attempt);
    const request = fixture.redraws[start + attempt - 1];
    assert.equal(request.adventure, adventure.id);
    assert.equal(request.selection, selection);
    assert.equal(request.intent.kind, "ask_gm", "Redraw must ask the GM privately even in Act mode");
    assert.equal(request.intent.source, "redraw");
    assert.match(request.intent.text, /\bredraw\b/i);
    assert.match(request.intent.text, /\bcurrent scene\b/i);
    assert.ok(!request.intent.text.includes(draft), "The composer draft must not go to the GM");
    await openTableMenu(page);
    await expect(redraw).toBeDisabled();
    await closeTableMenu(page);
    await expect(message).toHaveValue(draft);

    fixture.acceptRedraw();
    await expect(replies).toHaveCount(attempt);
    await expect(transcript).not.toContainText(request.intent.text);
    await expect(page.getByText("Artwork pending", { exact: true })).toBeVisible();
    await expect(button(page, "Submit")).toBeEnabled();
    await openTableMenu(page);
    await expect(redraw).toBeDisabled();
    await closeTableMenu(page);
    await expect(background).toBeVisible();
    await expect(background).toHaveAttribute("data-loaded", "true");
    await expect(message).toHaveValue(draft);
    await expect(mode.locator("option:checked")).toHaveText("Act");
    assert.equal(commandCount(), attempt, "Each redraw click must send exactly one player command");
    assert.equal(fixture.mutations.length, libraryMutations, "Redraw must not change library settings");
    return request.key;
  }

  const firstKey = await requestRedraw(1);
  fixture.failRedraw(adventure.id);
  await expect(page.getByText("Artwork unavailable", { exact: true })).toBeVisible();
  const retryKey = await requestRedraw(2);
  assert.notEqual(retryKey, firstKey, "Retrying failed artwork must submit a fresh request");
}

async function restoreLibrary(page, origin, fixture) {
  await loadLibrary(page, origin);
  const openName = /^(continue|play|open)$/i;
  const card = entry(page, saved.title, openName);
  const continueButton = control(card, openName);
  const newAdventure = control(page, /^(new adventure|start an adventure|start session zero)$/i);
  await expect(card.locator("time")).toHaveAttribute("datetime", saved.lastPlayed);
  const originalDocument = await page.evaluateHandle(() => document);

  // A no-content document response leaves the live library in place after
  // Continue. This models restoration without relying on Chromium's cache policy.
  let navigationIntercepted = false;
  await page.route((url) => url.origin === origin && url.pathname === "/table", async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    await route.fulfill({ status: 204 });
    navigationIntercepted = true;
  });
  const start = fixture.mutations.length;
  await continueButton.click();
  await expect.poll(() => navigationIntercepted, { message: "Continue must try to navigate after opening" }).toBe(true);
  await expect(page).toHaveURL(`${origin}/`);
  assert.equal(await page.evaluate((before) => document === before, originalDocument), true,
    "The original library document must still be mounted before restore");

  const playedAt = "2026-08-12T12:00:00.000Z";
  fixture.recordLastPlayed(saved.id, playedAt);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await expect(card.locator("time"), "Restoring the library must fetch the new last-played time")
    .toHaveAttribute("datetime", playedAt);
  await expect(continueButton).toBeEnabled();
  await expect(newAdventure).toBeEnabled();
  await newAdventure.click();
  await expect(page.getByRole("heading", { name: /choose a system/i })).toBeVisible();
  assert.equal(await page.evaluate((before) => document === before, originalDocument), true,
    "The restored controls must work without a new document");
  await originalDocument.dispose();
  assert.deepEqual(fixture.mutations.slice(start), [{ kind: "open", id: saved.id }],
    "Restoring the document must not automatically reopen an adventure");
}

async function restoreDraft(page) {
  const [response] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url());
      return response.request().method() === "GET" && url.pathname === "/api/library" && !url.search;
    }),
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))),
  ]);
  assert.equal(response.status(), 200, "Restoring a review must read the current draft");
  const { draft } = await response.json();
  await expect(page.getByText("Refreshing the library…", { exact: true })).toHaveCount(0);
  assert.ok(draft);
  return draft;
}

async function reviewAfterRestore(page, other, origin, fixture) {
  const fieldNames = {
    title: /^(adventure )?title$/i,
    character: /^character( name)?$/i,
    sheet: /^(character )?sheet$/i,
    world: /^world( setup| premise)?$/i,
    artStyle: /^(art|artwork|background) style$/i,
  };
  const field = (key) => text(page, fieldNames[key]);
  const stale = {
    title: "A title from the cached review",
    character: "Never submit this character",
    sheet: "A sheet edited in the old review only.",
    world: "A world edited in the old review only.",
    artStyle: "An illustration choice for the old review only",
  };
  const create = button(page, /^create( adventure)?$/i);
  const reviewName = /^review( draft| adventure| & create)?$/i;
  const resumeName = /^(resume|continue) (session zero|draft)$/i;
  const shelf = () => page.getByRole("heading", { name: /adventure library/i, level: 1 });

  async function writeEdits() {
    await artOptIn(page).check();
    for (const [key, value] of Object.entries(stale)) await field(key).fill(value);
  }

  async function expectFreshReview(draft) {
    for (const key of ["title", "character", "sheet", "world"]) await expect(field(key)).toHaveValue(draft[key]);
    await expect(artOptIn(page)).not.toBeChecked();
    await expect(create).toBeEnabled();
  }

  async function requireFreshReview(draft, stage, mutationCount) {
    // Either close the old review, block it pending explicit re-review, or
    // reset its fields and consent to the newly fetched draft.
    await expect.poll(async () => {
      if (!(await create.isVisible()) || !(await create.isEnabled())) return "safe";
      for (const key of ["title", "character", "sheet", "world"]) {
        if (await field(key).inputValue() !== draft[key]) return `Create is enabled with stale ${key}`;
      }
      return await artOptIn(page).isChecked() ? "Create is enabled with stale art consent" : "safe";
    }, { message: `${stage} must not leave stale edits or consent ready to submit` }).toBe("safe");
    assert.equal(fixture.mutations.length, mutationCount, `${stage} must not submit anything automatically`);

    const reviewAgain = button(page, /^(?:review draft|review (?:the )?(?:updated|current|new) draft|review again)$/i);
    if (await reviewAgain.isVisible() && await reviewAgain.isEnabled()) {
      await reviewAgain.click();
    } else {
      if (!(await shelf().isVisible())) await control(page, /^(?:(?:back|return) to )?(?:the )?library$/i).click();
      await control(page, resumeName).click();
      await button(page, reviewName).click();
    }
    await expectFreshReview(draft);
    assert.equal(fixture.mutations.length, mutationCount, "Opening another review must not submit anything");
  }

  await startDraft(page, origin, fixture);
  await button(page, reviewName).click();
  await writeEdits();
  const initialCount = fixture.mutations.length;
  const initial = await restoreDraft(page);
  for (const [key, value] of Object.entries(stale)) await expect(field(key)).toHaveValue(value);
  await expect(artOptIn(page)).toBeChecked();
  await expect(create).toBeEnabled();
  assert.equal(fixture.mutations.length, initialCount, "An unchanged restoration must keep edits without submitting them");

  await loadLibrary(other, origin);
  await control(other, resumeName).click();
  await talk(other, secondMessage, secondReply);
  const advanceCount = fixture.mutations.length;
  const advanced = await restoreDraft(page);
  assert.equal(advanced.id, initial.id);
  assert.equal(advanced.revision, initial.revision + 1);
  await requireFreshReview(advanced, "A newer revision of the same draft", advanceCount);
  await writeEdits();

  await button(other, "Discard draft").click();
  await button(other.getByRole("group", { name: "Confirm discard" }), "Discard draft").click();
  await expect(other.getByRole("heading", { name: /adventure library/i, level: 1 })).toBeVisible();
  await startDraft(other, origin, fixture);
  await talk(other, secondMessage, secondReply);
  const replacementCount = fixture.mutations.length;
  const replacement = await restoreDraft(page);
  assert.notEqual(replacement.id, advanced.id);
  assert.equal(replacement.revision, advanced.revision, "A replacement can have the same revision number as the old draft");
  await requireFreshReview(replacement, "A replacement with the same revision number", replacementCount);

  // Act only after explicitly reviewing the replacement again. Check the wire
  // payload as well as the fields, so stale backing state cannot pass.
  await create.click();
  await expect(heading(page, replacement.title).last()).toBeVisible();
  const [command] = fixture.mutations.slice(replacementCount);
  assert.equal(fixture.mutations.length, replacementCount + 1);
  assert.equal(command.kind, "create");
  assert.equal(command.id, replacement.id);
  assert.equal(command.revision, replacement.revision);
  for (const key of ["title", "character", "sheet", "world"]) assert.equal(command[key], replacement[key]);
  assert.notEqual(command.artStyle, stale.artStyle);
  assert.equal(command.artEnabled, false, "The replacement requires its own artwork opt-in");
}

await withLibraryBrowser(async ({ newPage, origin, fixture }) => {
  const desktop = await newPage({ viewport: { width: 1280, height: 850 } });
  await continueAndReload({ page: desktop, origin, fixture });
  await desktop.context().close();

  const drafting = await newPage(mobile);
  await startDraft(drafting, origin, fixture);
  await drafting.context().close();

  const resumed = await newPage(mobile);
  const adventure = await resumeReviewAndCreate(resumed, origin, fixture);
  await playWhileArtIsPending(resumed, origin, fixture, adventure);
  fixture.addLayoutAdventure();
  await compactLibraryRows(resumed, origin, fixture, adventure);

  for (const viewport of [
    { width: 1366, height: 768 },
    { width: 900, height: 1200 },
    { width: 667, height: 375 },
    { width: 844, height: 390 },
  ]) {
    const table = await newPage({ viewport });
    if (viewport.width === 1366) await compactLibraryRows(table, origin, fixture, adventure);
    await sceneAndComposerInView(table, origin, fixture);
    if (viewport.width === 667) await pausedNarrationHeaderDoesNotOverlap(table, fixture);
    await table.context().close();
  }

  await redrawWhileSceneArtIsPending(resumed, origin, fixture, adventure);
  await redrawCurrentScene(resumed, fixture, adventure);
  await resumed.context().close();

  const restored = await newPage({ viewport: { width: 1280, height: 850 } });
  await restoreLibrary(restored, origin, fixture);
  await restored.context().close();

  const review = await newPage(mobile);
  await reviewAfterRestore(review, await review.context().newPage(), origin, fixture);
  await review.context().close();

  const untitled = await newPage(mobile);
  await reviewAnUntitledDraft(untitled, origin, fixture);
  await untitled.context().close();
});

console.log("Library Chromium smoke passed: compact rows, mobile Session Zero, artwork and redraw, selected Table layouts, and library and draft restoration.");
