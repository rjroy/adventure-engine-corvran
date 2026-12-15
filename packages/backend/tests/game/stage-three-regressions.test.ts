import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlayerEvent, PlayerSnapshot } from "@corvran/shared";
import { z } from "zod";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import { openGame, type GameTable, type OpenGameOptions } from "../../src/game";
import { openStore, type Store } from "../../src/storage";
import { SYSTEM_MANIFEST, type HumanIntent, type Tool } from "../../src/table";
import { completion, scriptedProvider } from "./provider-fixture";

const linuxTest = test.skipIf(process.platform !== "linux");
const timeout = 90_000;
type Cast = ReturnType<typeof scriptedProvider>;
type Game = Awaited<ReturnType<typeof openGame>> & { store: Store };
type FixtureOptions = Partial<Pick<OpenGameOptions,
  "system" | "packageDirectories" | "random" | "world" | "elapsedBudgetMs" | "tokenBudget" | "toolCallBudget">>;

async function adventure<T>(run: (root: string) => Promise<T>) {
  const root = await mkdtemp(join(tmpdir(), "corvran-stage-three-"));
  try {
    return await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function play<T>(root: string, provider: OpenCodeProvider, run: (game: Game) => Promise<T>, options: FixtureOptions = {}) {
  const result = await openStore(root);
  assert.ok(result.status === "ready");
  const { store } = result;
  try {
    const game = await openGame({
      adventureID: "regression-library",
      system: "freeform",
      world: "A library holds a locked cabinet and a stack of annotated folios.",
      participants: [
        { id: "gm", name: "GM", role: "gm", controller: "agent" },
        { id: "kael", name: "Kael", role: "character", controller: "human" },
        { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
      ],
      ...options,
      store,
      provider,
    });
    try {
      return await run({ ...game, store });
    } finally {
      await game.close();
    }
  } finally {
    store.close();
  }
}

function submit(table: GameTable, key: string, intent: HumanIntent) {
  return table.submit({ key, expectedRevision: table.humanView().sceneRevision, intent });
}

async function request(table: GameTable, key: string, intent: HumanIntent) {
  const receipt = await submit(table, key, intent);
  assert.ok(receipt.ok && receipt.id, `expected a receipt for ${key}`);
  return receipt.id;
}

async function invite(table: GameTable, cast: Cast, key = "wait-for-caldris") {
  const id = await request(table, key, { kind: "wait" });
  await cast.batch(table, "gm_turn", [{ name: "invite", character: "caldris" }]);
  return id;
}

async function diceSystem(
  root: string, random: () => number, checkDice = [{ label: "amber", sides: 8 }, { label: "violet", sides: 6 }],
): Promise<FixtureOptions> {
  const directory = join(root, "fixture-system");
  await mkdir(directory);
  await Promise.all([
    writeFile(join(directory, SYSTEM_MANIFEST), JSON.stringify({
      version: 1, id: "fixture-dice", bootstrap: "gm.md", introductions: { character: "player.md" },
      references: [], capabilities: ["dice"],
      checkDice,
    })),
    writeFile(join(directory, "gm.md"), "Offer stakes before rolling both dice."),
    writeFile(join(directory, "player.md"), "Choose whether to accept offered stakes."),
  ]);
  return { system: "fixture-dice", packageDirectories: [directory], random };
}

async function offeredCheck({ table, player }: Game, cast: Cast) {
  const pending = await request(table, "open-cabinet", { kind: "perform_action", text: "I pry the cabinet open." });
  await cast.batch(table, "gm_turn", [{
    name: "offer_check", request: pending, difficulty: 7, stakes: "The lock could stick.",
  }]);
  const check = (await player.snapshot()).activeCheck?.id;
  assert.ok(check);
  return check;
}

async function acceptedCheck(game: Game, cast: Cast) {
  const check = await offeredCheck(game, cast);
  const acceptance = await request(game.table, "accept-cabinet-stakes", { kind: "check_response", id: check, choice: "accept" });
  return { check, acceptance };
}

const refusal = "The owner withdraws permission before the roll.";

linuxTest("CROSS-01: large model context cannot strand a turn on metered private history", () => adventure(async (root) => {
  const exchangeLimit = 32_000;
  const limits = { tokenBudget: exchangeLimit };
  const cast = scriptedProvider({ contextTokens: 500_512, outputTokens: 512 });
  const facts = [
    ["🧭", "The archivist kept a basil seal."],
    ["🔑", "The cedar key is under the lectern."],
    ["🕯", "The lantern goes out at midnight."],
  ] as const;
  const filler = " Unsorted minutes from the archives.";
  const section = filler.repeat(Math.ceil(exchangeLimit * 2 / filler.length));
  const privateHistory = facts.map(([marker, fact]) => `${marker} ${fact}`).join(section);
  const notes = { kind: "gm-notes" } as const;
  const scope = { role: "gm" } as const;
  const earlierObservation = "The archivist points toward the eastern gallery.";
  await play(root, cast.provider, async ({ table }) => {
    const id = await request(table, "approach-archivist", { kind: "perform_action", text: "I approach the archivist." });
    await cast.batch(table, "gm_turn", [{
      name: "adjudicate", request: id, observations: [{ to: "kael", text: earlierObservation }],
    }]);
  }, limits);
  // Seed optional GM context without dozens of setup turns or an unrealistically
  // long SDK completion. An owner can edit this continuity between sessions.
  await writeFile(join(root, "gm", "notes.md"), privateHistory);

  const key = "ask-for-the-lectern";
  const intent = { kind: "say", text: "I approach the lectern." } as const;
  const observation = "You reach the lectern.";
  const setup = await play(root, cast.provider, async ({ table, player, store }) => {
    const snapshot = await player.snapshot();
    assert.deepEqual(snapshot.transcript.map(({ text }) => text), [earlierObservation]);
    const checkpoint = await store.restoreCheckpoint();
    const receipt = await submit(table, key, intent);
    if (!receipt.ok) {
      assert.deepEqual(await player.snapshot(), snapshot, "rejection must not publish or block the human floor");
      assert.deepEqual(await store.restoreCheckpoint(), checkpoint, "an unserviceable turn must not be durably accepted");
      assert.deepEqual(await store.pending(), []);
      assert.equal(await store.readMarkdown(notes, scope), privateHistory);
      return undefined;
    }
    assert.ok(receipt.id);
    return { id: receipt.id, snapshot };
  }, limits);
  if (!setup) return;

  const measured: { tool: string; tokens: number }[] = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const completed = await play(root, cast.provider, async ({ table, player, store }) => {
      if (table.humanView().floor === "paused") await table.resume();
      await cast.turn(table, "gm", (tool, input, bytes) => {
        // Model metered usage, not the SDK's fallback for missing usage.
        const usage = { promptTokens: Math.ceil(bytes / 4), completionTokens: 87 };
        measured.push({ tool, tokens: usage.promptTokens + usage.completionTokens });
        const visibleFacts = facts.filter(([marker, fact]) => input.includes(marker) || input.includes(fact))
          .map(([, fact]) => fact);
        if (tool === "save_continuity") {
          return completion(tool, visibleFacts.join(" ") || "Archived minutes reviewed.", { usage });
        }
        assert.equal(tool, "gm_turn");
        assert.ok(input.includes(intent.text));
        assert.deepEqual(visibleFacts, facts.map(([, fact]) => fact), "adjudication needs the granted facts across all history sections");
        return completion(tool, [{
          name: "adjudicate", request: setup.id, observations: [{ to: "kael", text: observation }],
        }], { usage });
      });
      const snapshot = await player.snapshot();
      if (snapshot.floor === "paused") {
        assert.deepEqual(snapshot.transcript, setup.snapshot.transcript);
        assert.deepEqual((await store.pending()).map(({ id }) => id), [setup.id]);
        return false;
      }
      assert.equal(snapshot.floor, "human");
      assert.deepEqual(snapshot.transcript.map(({ text }) => text), [earlierObservation, observation]);
      assert.deepEqual(await store.pending(), []);
      assert.ok(!facts.some(([, fact]) => JSON.stringify(snapshot).includes(fact)), "private GM history must stay private");
      return true;
    }, limits);
    if (completed) {
      assert.ok(measured.filter(({ tool }) => tool === "save_continuity").every(({ tokens }) => tokens <= exchangeLimit),
        "reflection requests must also fit the Table exchange budget");
      return;
    }
  }
  assert.fail(`reopen/resume did not finish the admitted turn; metered provider calls: ${JSON.stringify(measured)}`);
}), timeout);

linuxTest("CROSS-02: an unmetered long check cannot strand the game after drawing dice", () => adventure(async (root) => {
  let draws = 0;
  const system = await diceSystem(root, () => { draws++; return 0.5; }, [{ label: "amber", sides: 8 }]);
  const limits = { ...system, tokenBudget: 32_000 };
  const cast = scriptedProvider({ contextTokens: 32_768, outputTokens: 512 });
  const unmetered = { usage: false };
  // Either leg fits this provider individually. Repeating both mandatory CJK
  // inputs on the roll and adjudication legs can exhaust the exchange budget.
  const longAttempt = `I examine every mark on the cabinet: ${"查".repeat(3_000)}`;
  const longAcceptance = `I take the risk: ${"准".repeat(3_000)}`;
  const observation = "The amber catch releases.";

  async function leaveCabinet({ table, player }: Pick<Game, "table" | "player">, key: string) {
    const question = "Can I leave the cabinet as it is?";
    const next = await request(table, key, { kind: "ask_gm", text: question });
    await cast.turn(table, "gm", (tool, input) => {
      if (tool === "save_continuity") return completion("save_continuity", "The cabinet was left closed.", unmetered);
      assert.equal(tool, "gm_turn");
      assert.ok(input.includes(question));
      return completion("gm_turn", [{ name: "answer", request: next, text: "Yes." }], unmetered);
    });
    const snapshot = await player.snapshot();
    assert.equal(snapshot.transcript.at(-1)?.text, "Yes.");
    assert.equal(snapshot.floor, "human");
    assert.equal(draws, 0);
  }

  async function advanceCheck({ table, player, store }: Game, check: string, id: string) {
    if (table.humanView().floor === "paused") await table.resume();
    if (table.humanView().floor === "table") {
      await cast.turn(table, "gm", (tool, input) => {
        if (tool === "save_continuity") return completion("save_continuity", "The cabinet has an amber catch.", unmetered);
        assert.equal(tool, "gm_turn");
        // A recovered roll may be injected directly or fetched through the
        // same query. Either way the provider must see the actual die result.
        if (!input.includes('"label":"amber","value":5')) {
          return completion("gm_turn", [{ name: "roll_check", id: check }], unmetered);
        }
        return completion("gm_turn", [{
          name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }],
        }], unmetered);
      });
    }
    assert.ok(draws <= 1, "resuming must never redraw");
    const snapshot = await player.snapshot();
    if (snapshot.floor !== "human") {
      assert.ok((await store.pending()).some((work) => work.id === id), "pending adjudication must remain durable");
      if (draws === 1) {
        assert.deepEqual(await store.once(id, check, () => { throw new Error("the draw was not durable"); }), [5]);
      }
      return false;
    }

    assert.deepEqual(await store.pending(), []);
    const last = snapshot.transcript.at(-1);
    if (last?.kind === "refusal") {
      assert.equal(draws, 0, "refusal is safe only before the irreversible draw");
      assert.equal(last.request, id);
      await leaveCabinet({ table, player }, "continue-after-safe-refusal");
    } else {
      assert.equal(draws, 1);
      assert.equal(snapshot.transcript.filter(({ text }) => text === observation).length, 1);
      assert.deepEqual(table.inspect().rolls, [{ check, dice: [{ label: "amber", value: 5 }] }]);
    }
    return true;
  }

  const started = await play(root, cast.provider, async (game) => {
    const { table, player, store } = game;
    const attempt = await request(table, "long-cabinet-attempt", { kind: "perform_action", text: longAttempt });
    await cast.turn(table, "gm", (tool, input) => {
      assert.equal(tool, "gm_turn");
      assert.ok(input.includes(longAttempt));
      return completion("gm_turn", [{
        name: "offer_check", request: attempt, difficulty: 4, stakes: "The catch could jam.",
      }], unmetered);
    });
    const offer = await player.snapshot();
    const check = offer.activeCheck?.id;
    assert.ok(check);
    const key = "accept-unmetered-check";
    const acceptance = await submit(table, key, { kind: "check_response", id: check, choice: "accept", text: longAcceptance });
    if (!acceptance.ok) {
      assert.equal(draws, 0);
      assert.deepEqual(await store.pending(), []);
      assert.deepEqual(await player.snapshot(), offer, "rejecting a large acceptance must leave the offer playable");
      await leaveCabinet(game, key);
      return undefined;
    }
    const id = acceptance.id;
    assert.ok(id);
    return { check, id, completed: await advanceCheck(game, check, id) };
  }, limits);

  if (started && !started.completed) {
    await play(root, cast.provider, async (game) => {
      const before = draws;
      let completed = await advanceCheck(game, started.check, started.id);
      // A resumed exchange may yield at its first durable roll boundary.
      if (!completed && before === 0 && draws === 1) completed = await advanceCheck(game, started.check, started.id);
      assert.ok(completed, `reopening and resuming must not repeat the same budget stall: ${game.table.humanView().pauseReason}`);
    }, limits);
  }
}), timeout);

linuxTest("GAME-01: the GM may refuse an accepted check before any dice receipt exists", () => adventure(async (root) => {
  let draws = 0;
  const system = await diceSystem(root, () => { draws++; return 0.5; });
  const cast = scriptedProvider();
  await play(root, cast.provider, async (game) => {
    const { table, player, store } = game;
    const { check, acceptance } = await acceptedCheck(game, cast);
    await cast.batch(table, "gm_turn", [{ name: "refuse", request: acceptance, reason: refusal }]);

    const snapshot = await player.snapshot();
    assert.equal(snapshot.floor, "human", "a pre-roll refusal must complete the exchange, not pause it");
    const last = snapshot.transcript.at(-1);
    assert.ok(last?.kind === "refusal");
    assert.equal(last.request, acceptance);
    assert.equal(last.text, refusal);
    assert.equal(table.inspect().checks.find(({ id }) => id === check)?.status, "declined");
    assert.deepEqual(await store.pending(), []);
    assert.deepEqual(table.inspect().rolls, []);
    assert.equal(draws, 0);
    // once returns existing dice even for completed work. A throwing producer
    // makes this an absence check without creating a receipt.
    await assert.rejects(store.once(acceptance, check, () => { throw new Error("expected no roll"); }));
  }, system);
}), timeout);

linuxTest("GAME-01: refusal cannot discard dice journaled before a checkpoint and restart", () => adventure(async (root) => {
  let draws = 0;
  const system = await diceSystem(root, () => { draws++; return 0.5; });
  const cast = scriptedProvider();
  const savedDice = [7, 3];
  const { check, acceptance } = await play(root, cast.provider, async (game) => {
    const ids = await acceptedCheck(game, cast);
    // Model the durable roll write landing before the activation checkpoint.
    await game.store.once(ids.acceptance, ids.check, () => savedDice);
    assert.deepEqual(game.table.inspect().rolls, []);
    return ids;
  }, system);

  await play(root, cast.provider, async ({ table, player, store }) => {
    assert.equal(table.inspect().checks.find(({ id }) => id === check)?.status, "accepted");
    await cast.batch(table, "gm_turn", [{ name: "refuse", request: acceptance, reason: refusal }]);
    assert.ok(!(await player.snapshot()).transcript.some(({ kind }) => kind === "refusal"));
    assert.deepEqual((await store.pending()).map(({ id }) => id), [acceptance]);
    assert.deepEqual(await store.once(acceptance, check, () => { throw new Error("saved dice are missing"); }), savedDice);

    if (table.humanView().floor === "paused") await table.resume();
    const observation = "The lock slips free.";
    let calls = 0;
    await cast.turn(table, "gm", (tool, input) => {
      assert.equal(tool, "gm_turn");
      if (++calls === 1) return completion("gm_turn", [{ name: "roll_check", id: check }]);
      assert.ok(input.includes('"label":"amber","value":7'));
      assert.ok(input.includes('"label":"violet","value":3'));
      return completion("gm_turn", [{
        name: "adjudicate", request: acceptance, observations: [{ to: "kael", text: observation }],
      }]);
    });
    assert.equal(calls, 2);
    assert.equal((await player.snapshot()).transcript.at(-1)?.text, observation);
    assert.equal(draws, 0, "the saved operation, not a new draw, must supply the dice");
  }, system);
}), timeout);

function unread(table: GameTable) {
  const record = table.inspect().participants.find(({ participant }) => participant.id === "caldris");
  assert.ok(record);
  return record.inbox.slice(record.read);
}

async function replayThrough(player: Game["player"], after: number, through: number) {
  const events: PlayerEvent[] = [];
  if (after === through) return events;
  for await (const event of player.events(after, AbortSignal.timeout(5_000))) {
    events.push(event);
    if (event.cursor === through) break;
  }
  assert.equal(events.at(-1)?.cursor, through);
  return events;
}

function briefFeedback(deliveries: PlayerSnapshot["transcript"], request: string) {
  assert.equal(deliveries.length, 1, "the player needs exactly one visible result for this turn");
  const [feedback] = deliveries;
  assert.equal(feedback.kind, "observation");
  assert.equal(feedback.request, request);
  assert.ok(feedback.text.trim().length > 0 && feedback.text.length <= 200, "feedback should be brief and nonempty");
  return feedback;
}

linuxTest("TURN-FEEDBACK: a redundant invite to the active guest cannot discard a valid GM answer", () => adventure(async (root) => {
  const cast = scriptedProvider();
  const question = "Do I recognize the engraving from my apprenticeship?";
  const answer = "Yes. It is the private mark of the juniper guild.";
  const { before, waitSnapshot } = await play(root, cast.provider, async ({ table, player, store }) => {
    const before = (await player.snapshot()).cursor;
    const wait = await invite(table, cast);
    const waitSnapshot = await player.snapshot();
    briefFeedback(waitSnapshot.transcript, wait);
    await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind: "ask_gm", text: question } }]);
    const { pending, guest } = table.inspect();
    assert.equal(guest, "caldris");
    assert.equal(pending.length, 1);
    const id = pending[0].id;

    await cast.batch(table, "gm_turn", [
      { name: "answer", request: id, text: answer },
      { name: "invite", character: "caldris" },
    ]);

    const snapshot = await player.snapshot();
    assert.equal(snapshot.floor, "table", "the answer should commit and wake Caldris, not pause the table");
    assert.deepEqual(snapshot.transcript, waitSnapshot.transcript);
    assert.deepEqual(await store.pending(), []);
    assert.deepEqual(table.inspect().invitations, [], "Caldris must not get another invitation");
    assert.deepEqual(unread(table).map(({ kind, request, text }) => ({ kind, request, text })), [
      { kind: "answer", request: id, text: answer },
    ]);
    return { before, waitSnapshot };
  });

  await play(root, cast.provider, async ({ table, player }) => {
    await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind: "wait" } }], (input) => {
      assert.ok(input.includes(question) && input.includes(answer), "the reply must wake its original requester after reopen");
    });
    const snapshot = await player.snapshot();
    assert.equal(snapshot.floor, "human");
    assert.deepEqual(snapshot.transcript, waitSnapshot.transcript, "only the human Wait belongs in the player's transcript");
    const events = await replayThrough(player, before, snapshot.cursor);
    const deliveries = events.filter((event) => event.kind === "delivery");
    assert.deepEqual(deliveries.map(({ delivery }) => delivery), waitSnapshot.transcript);
    assert.ok(deliveries.every(({ cursor }) => cursor <= waitSnapshot.cursor), "feedback must publish before the NPC exchange");
    const projection = JSON.stringify({ snapshot, events });
    assert.ok(!projection.includes(question) && !projection.includes(answer));
  });
}), timeout);

const hiddenWorld = "Behind the cabinet, a mercury counterweight slips into a hidden catch.";
const npcObservation = "Caldris recognizes the ivory cipher embroidered inside his cuff.";

for (const kind of ["wait", "decline"] as const) {
  linuxTest(`TURN-FEEDBACK: ${kind} with only a GM handoff gives durable neutral feedback`, () => adventure(async (root) => {
    const cast = scriptedProvider();
    let draws = 0;
    const system = kind === "decline" ? await diceSystem(root, () => { draws++; return 0.5; }) : {};
    const options = { ...system, world: hiddenWorld };
    const { before, committed, feedback } = await play(root, cast.provider, async (game) => {
      const { table, player, store } = game;
      const check = kind === "decline" ? await offeredCheck(game, cast) : undefined;
      const before = await player.snapshot();
      const id = await request(table, `silent-${kind}`, check
        ? { kind: "check_response", id: check, choice: "decline" }
        : { kind: "wait" });
      await cast.turn(table, "gm", (tool) => {
        assert.equal(tool, "gm_turn");
        return completion("gm_turn", [{ name: "handoff" }]);
      });

      const committed = await player.snapshot();
      assert.equal(committed.floor, "human");
      assert.equal(committed.activeCheck, undefined);
      assert.deepEqual(committed.transcript.slice(0, before.transcript.length), before.transcript);
      const feedback = briefFeedback(committed.transcript.slice(before.transcript.length), id);
      assert.deepEqual(await store.pending(), []);
      assert.equal(table.inspect().world, hiddenWorld, "neutral feedback must not change the world");
      assert.deepEqual(table.inspect().rolls, []);
      assert.equal(draws, 0);
      if (check) assert.equal(table.inspect().checks.find(({ id }) => id === check)?.status, "declined");
      return { before, committed, feedback };
    }, options);

    await play(root, cast.provider, async ({ player }) => {
      const restored = await player.snapshot();
      assert.deepEqual(restored, committed);
      const events = await replayThrough(player, before.cursor, restored.cursor);
      assert.deepEqual(events.flatMap((event) => event.kind === "delivery" ? [event.delivery] : []), [feedback]);
      assert.ok(!JSON.stringify({ snapshot: restored, events }).includes("mercury counterweight"));
    }, options);
  }), timeout);
}

for (const kind of ["perform_action", "say"] as const) {
  linuxTest(`TURN-FEEDBACK: a silent ${kind} gives the player durable feedback before the guest acts`, () => adventure(async (root) => {
    const cast = scriptedProvider();
    const action = kind === "perform_action";
    const intent = action ? { kind, text: "I try the cabinet handle." }
      : { kind, text: "Have you seen this symbol before?", to: "caldris" };
    const { before, committed } = await play(root, cast.provider, async ({ table, player, store }) => {
      const before = (await player.snapshot()).cursor;
      const id = await request(table, "silent-outcome", intent);
      const adjudicate: Tool = action ? { name: "adjudicate", request: id, world: hiddenWorld } : {
        name: "adjudicate", request: id, observations: [{ to: "caldris", text: npcObservation }],
      };
      await cast.turn(table, "gm", (tool) => {
        assert.equal(tool, "gm_turn");
        // The provider never supplies a human observation, including on any retry.
        return completion("gm_turn", [adjudicate, { name: "invite", character: "caldris" }]);
      });

      const committed = await player.snapshot();
      assert.equal(committed.floor, "table", "the invited guest should still have a turn queued");
      assert.deepEqual(await store.pending(), []);
      const feedback = briefFeedback(committed.transcript, id);
      assert.notEqual(feedback.text, intent.text, "the feedback must do more than echo the player's input");
      return { before, committed };
    });

    await play(root, cast.provider, async ({ table, player }) => {
      const restored = await player.snapshot();
      assert.deepEqual(restored, committed);
      const events = await replayThrough(player, before, restored.cursor);
      assert.deepEqual(events.flatMap((event) => event.kind === "delivery" ? [event.delivery] : []), committed.transcript);
      const projection = JSON.stringify({ snapshot: restored, events });
      assert.ok(!projection.includes("mercury counterweight") && !projection.includes("ivory cipher"));
      if (action) assert.equal(table.inspect().world, hiddenWorld);
      else assert.deepEqual(unread(table).map(({ text }) => text), [npcObservation], "the private outcome must commit exactly once");
      await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind: "wait" } }]);
      const settled = await player.snapshot();
      assert.equal(settled.floor, "human");
      assert.deepEqual(settled.transcript, committed.transcript, "guest follow-up must not duplicate feedback");
    });
  }), timeout);
}

linuxTest("GAME-02: failed reflection keeps dormant unread deliveries and the private wake for retry", () => adventure(async (root) => {
  const question = "I inspect the folios for the relevant index.";
  const reply = "You can read the index only in the southern light.";
  const remembered = "I saw the numbered marginalia firsthand before reading the private index.";
  const labels = Array.from({ length: 10 }, (_, index) => `Marginal note ${index + 1}:`);
  const seed = scriptedProvider({ contextTokens: 16_384, outputTokens: 8_192 });
  const expected = await play(root, seed.provider, async ({ table }) => {
    await invite(table, seed);
    await seed.batch(table, "character_turn", [{ name: "intent", intent: { kind: "perform_action", text: question } }]);
    const pending = table.inspect().pending[0];
    assert.ok(pending);
    await seed.batch(table, "gm_turn", [
      ...labels.map((label) => ({
        name: "observe" as const, to: "caldris",
        text: label + " a chalk line follows the margin.".repeat(20),
      })),
      { name: "answer", request: pending.id, text: reply },
    ]);
    assert.equal(table.inspect().wakes.length, 1);
    assert.equal(unread(table).length, labels.length + 1);
    return { deliveries: unread(table), wakes: table.inspect().wakes };
  });

  const cast = scriptedProvider({ contextTokens: 4_800, outputTokens: 512 });
  const continuity = { kind: "character-memory", owner: "caldris", id: "continuity" } as const;
  const scope = { role: "character", character: "caldris" } as const;
  const injectedFailure = await play(root, cast.provider, async ({ table, store }) => {
    const prior = await store.readMarkdown(continuity, scope);
    let reflected = false;
    let failedAfterReflection = false;
    await cast.turn(table, "caldris", (tool) => {
      if (tool === "save_continuity" && !reflected) {
        reflected = true;
        return completion("save_continuity", "This tentative replacement must not persist.");
      }
      failedAfterReflection = reflected;
      return new Response(null, { status: 503 });
    });
    assert.equal(table.humanView().floor, "paused");
    assert.deepEqual(unread(table), expected.deliveries);
    assert.deepEqual(table.inspect().wakes, expected.wakes);
    assert.equal(await store.readMarkdown(continuity, scope), prior);
    return failedAfterReflection;
  });

  await play(root, cast.provider, async ({ table }) => {
    assert.deepEqual(unread(table), expected.deliveries);
    assert.deepEqual(table.inspect().wakes, expected.wakes);
    await table.resume();
    const seen = new Set<string>();
    let reflectedUnread = false;
    let resumed = false;
    await cast.turn(table, "caldris", (tool, input) => {
      const mentioned = labels.filter((label) => input.includes(label));
      for (const label of mentioned) seen.add(label);
      if (tool === "save_continuity") {
        reflectedUnread ||= mentioned.length > 0;
        return completion("save_continuity", remembered);
      }
      assert.equal(tool, "character_turn");
      assert.ok(input.includes(reply) && input.includes(question), "the resumed turn needs the linked private reply and request");
      assert.ok(input.includes(remembered), "the turn must use the replacement recollection");
      resumed = true;
      return completion("character_turn", [{ name: "intent", intent: { kind: "wait" } }]);
    });
    assert.ok(reflectedUnread, "reflection must receive unread observations, not just the prior request history");
    assert.ok(resumed, "a compacted inbox must allow the interrupted turn to finish");
    assert.equal(seen.size, labels.length, "each formerly unread delivery must reach reflection or the turn");
    assert.equal(table.humanView().floor, "human");
    assert.deepEqual(unread(table), []);
  });
  assert.ok(injectedFailure, "the first attempt must reach the injected provider failure after reflection");
}), timeout);

for (const [kind, internalDetail] of [
  ["ask_gm", /question/i],
  ["request_character_change", /character change/i],
] as const) {
  linuxTest(`GAME-03: a paused NPC ${kind} does not expose its cause in snapshot or replay`, () => adventure(async (root) => {
    const cast = scriptedProvider();
    await play(root, cast.provider, async ({ table, player }) => {
      await invite(table, cast);
      const secret = "Only Caldris knows about the indigo seal.";
      await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind, text: secret } }]);
      const before = await player.snapshot();
      await cast.batch(table, "gm_turn", [{ name: "handoff" }], (input) => assert.ok(input.includes(secret)));

      const snapshot = await player.snapshot();
      assert.equal(snapshot.floor, "paused", "the player must still know play is paused");
      const events: PlayerEvent[] = [];
      for await (const event of player.events(before.cursor, AbortSignal.timeout(5_000))) {
        events.push(event);
        if (event.cursor === snapshot.cursor) break;
      }
      assert.ok(events.some((event) => event.kind === "state" && event.state.floor === "paused"));
      assert.doesNotMatch(snapshot.pauseReason ?? "", internalDetail);
      for (const event of events) {
        if (event.kind === "state") assert.doesNotMatch(event.state.pauseReason ?? "", internalDetail);
      }
      assert.ok(!JSON.stringify({ snapshot, events }).includes(secret));
    });
  }), timeout);
}

linuxTest("GAME-04: mandatory context overflow rejects before acceptance and a smaller retry still plays", () => adventure(async (root) => {
  const cast = scriptedProvider({ contextTokens: 4_096, outputTokens: 512 });
  const key = "read-the-margin";
  await play(root, cast.provider, async ({ table, player, store }) => {
    const before = await player.snapshot();
    // The text itself fits in 4,096 bytes, but not alongside the role prompt,
    // wire envelope and reserved output of this actual provider configuration.
    const oversized = "margin ".repeat(505).trim();
    const receipt = await submit(table, key, { kind: "say", text: oversized });
    assert.equal(receipt.ok, false, "an impossible activation must not receive a command receipt");
    assert.deepEqual(await store.pending(), []);
    assert.deepEqual(await player.snapshot(), before);
  });

  await play(root, cast.provider, async ({ table, player }) => {
    const text = "I ask who wrote the margin notes.";
    const pending = await request(table, key, { kind: "say", text });
    const observation = "The librarian points to a brass nameplate.";
    await cast.batch(table, "gm_turn", [{
      name: "adjudicate", request: pending, observations: [{ to: "kael", text: observation }],
    }], (input) => assert.ok(input.includes(text)));
    assert.equal((await player.snapshot()).transcript.at(-1)?.text, observation);
    assert.equal(table.humanView().floor, "human");
  });
}), timeout);

async function findAdmissionEdge(
  { table, store }: Game, key: string, limit: number, intentAt: (padding: number) => HumanIntent,
) {
  // Start above the available prompt space and stop at the first acceptance.
  // Rejections perform no SDK work, and reusing the key proves it stays free.
  for (let padding = limit; padding >= 0; padding--) {
    const receipt = await submit(table, key, intentAt(padding));
    if (receipt.ok) {
      assert.ok(receipt.id, "the accepted turn must have a request");
      return { padding, id: receipt.id };
    }
    if (padding === limit) assert.deepEqual(await store.pending(), []);
  }
  assert.fail("even a short version of the command was rejected");
}

linuxTest("GAME-04: a near-limit Freeform turn leaves room for nonempty reflection", () => adventure(async (root) => {
  const contextTokens = 4_096;
  const cast = scriptedProvider({ contextTokens, outputTokens: 512 });
  await play(root, cast.provider, async (game) => {
    const { table, player, store } = game;
    await request(table, "wait-in-library", { kind: "wait" });
    await cast.batch(table, "gm_turn", [{ name: "handoff" }]);
    const textAt = (padding: number) => `I read the margin: ${"x".repeat(padding)}`;
    const { id, padding } = await findAdmissionEdge(game, "long-say", contextTokens, (size) => ({
      kind: "say", text: textAt(size),
    }));

    const observation = "You find the name of the copyist.";
    await cast.turn(table, "gm", (tool, input) => {
      if (tool === "save_continuity") return completion("save_continuity", "I");
      assert.equal(tool, "gm_turn");
      assert.ok(input.includes(textAt(padding).trimEnd()));
      return completion("gm_turn", [{ name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }] }]);
    });
    const snapshot = await player.snapshot();
    assert.equal(snapshot.floor, "human", "an admitted Say must finish even if the prior Wait needs reflection");
    assert.equal(snapshot.transcript.at(-1)?.text, observation);
    assert.deepEqual(await store.pending(), []);
  });
}), timeout);

linuxTest("GAME-04: an admitted Apocrypha acceptance can adjudicate after receiving the dice", async () => {
  const contextTokens = 8_192;
  const cast = scriptedProvider({ contextTokens, outputTokens: 512 });
  let draws = 0;
  const system = { system: "apocrypha", random: () => { draws++; return 0.5; } };
  const key = "accept-with-note";
  function acceptance(check: string, padding: number): HumanIntent {
    return { kind: "check_response", id: check, choice: "accept", text: `I accept: ${"x".repeat(padding)}` };
  }

  // Calibrate on a separate save. In the actual turn, leave one ASCII byte
  // below that edge for the fixture's shortest valid reflection. That byte
  // cannot also accommodate the dice result of a proper roll_check query.
  const edge = await adventure((root) => play(root, cast.provider, async (game) => {
    const check = await offeredCheck(game, cast);
    return (await findAdmissionEdge(game, key, contextTokens, (size) => acceptance(check, size))).padding;
  }, system));
  assert.equal(draws, 0, "calibration submits commands but never steps an accepted check");

  await adventure(async (root) => {
    await play(root, cast.provider, async (game) => {
      const { table, player, store } = game;
      const check = await offeredCheck(game, cast);
      const offered = await player.snapshot();
      let padding = Math.max(0, edge - 1);
      const receipt = await submit(table, key, acceptance(check, padding));
      let id: string;
      if (receipt.ok) {
        assert.ok(receipt.id);
        id = receipt.id;
      } else {
        assert.equal(draws, 0, "safe rejection must happen before any dice are drawn");
        assert.deepEqual(await store.pending(), []);
        assert.deepEqual(await player.snapshot(), offered, "rejection must not consume the offer");
        padding = 0;
        id = await request(table, key, acceptance(check, padding));
      }

      const observation = "The cabinet opens.";
      let askedForRoll = false;
      await cast.turn(table, "gm", (tool, input) => {
        if (tool === "save_continuity") return completion("save_continuity", "I");
        assert.equal(tool, "gm_turn");
        if (!askedForRoll) {
          assert.ok(input.includes(`I accept: ${"x".repeat(padding)}`.trimEnd()));
          askedForRoll = true;
          return completion("gm_turn", [{ name: "roll_check", id: check }]);
        }
        assert.ok(input.includes('"label":"hope"') && input.includes('"label":"fear"'), "the same exchange must include the dice");
        return completion("gm_turn", [{ name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }] }]);
      });
      const snapshot = await player.snapshot();
      assert.equal(snapshot.floor, "human", `the accepted check must finish after the dice query (drew ${draws} dice)`);
      assert.equal(snapshot.transcript.at(-1)?.text, observation);
      assert.deepEqual(await store.pending(), []);
      assert.equal(draws, 2);
    }, system);
  });
}, timeout);

linuxTest("BTR-01: a durable damage roll remains playable after a replacement search and provider failure", () =>
  adventure(async (root) => {
    const outputTokens = 512;
    const contextTokens = 4_250;
    const cast = scriptedProvider({ contextTokens, outputTokens });
    let draws = 0;
    const limits = { toolCallBudget: 2, random: () => { draws++; return 0.9999; } };
    const longSearch = { name: "search_world", query: "查".repeat(200) } as const;
    const shortSearch = { name: "search_world", query: "hinge" } as const;
    const damage = {
      name: "roll_dice", id: "damage", groups: [
        { count: 4, sides: 1000, label: "Impact", modifier: 3 },
        { count: 4, sides: 1000, label: "Sparks", modifier: -2 },
        { count: 4, sides: 1000, label: "Debris", modifier: 0 },
      ],
    } satisfies Tool;
    const observation = "The cabinet door breaks open.";
    const diceReceipt = z.object({
      id: z.string(),
      groups: z.array(z.object({ faces: z.array(z.number()), total: z.number() }).passthrough()),
      total: z.number(),
    }).passthrough();
    const prompt = z.object({
      results: z.array(z.object({
        call: z.object({ name: z.string(), query: z.string().optional() }),
        result: z.object({ diceRoll: diceReceipt.optional() }),
      })),
    });
    function results(input: string, bytes: number) {
      assert.ok(bytes + outputTokens <= contextTokens, "the real provider request must fit its context");
      return prompt.parse(JSON.parse(input.slice(input.lastIndexOf("\n") + 1))).results;
    }

    const id = await play(root, cast.provider, async ({ table, store, player }) => {
      const id = await request(table, "strike-cabinet", { kind: "perform_action", text: "I strike the cabinet." });
      await cast.turn(table, "gm", (tool, input, bytes) => {
        assert.equal(tool, "gm_turn");
        const read = results(input, bytes).find(({ call }) => call.name === "search_world");
        if (!read) return completion(tool, [longSearch]);
        assert.deepEqual(read.call, longSearch);
        // Only the search should survive the pause, not this over-budget draft.
        return completion(tool, [
          { name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }] },
          { name: "handoff" },
        ]);
      });
      assert.equal(table.humanView().floor, "paused");
      assert.match(table.humanView().pauseReason ?? "", /tool call budget/i);
      const checkpoint = await store.restoreCheckpoint();
      const saved = z.object({ progress: z.object({ reads: z.array(z.unknown()) }) }).parse(checkpoint?.state);
      assert.deepEqual(saved.progress.reads, [longSearch]);
      assert.deepEqual((await player.snapshot()).transcript, []);
      assert.deepEqual(await store.operations(id), []);
      return id;
    }, limits);

    const interrupted = await play(root, cast.provider, async ({ table, store, player }) => {
      await table.resume();
      let received: z.infer<typeof diceReceipt> | undefined;
      await cast.turn(table, "gm", (tool, input, bytes) => {
        assert.equal(tool, "gm_turn");
        const batch = results(input, bytes);
        const read = batch.find(({ call }) => call.name === "search_world");
        const roll = batch.find(({ call }) => call.name === "roll_dice")?.result.diceRoll;
        if (!roll) {
          assert.deepEqual(read?.call, longSearch, "the first resume must replay the long checkpointed search");
          return completion(tool, [shortSearch, damage]);
        }
        assert.deepEqual(read?.call, shortSearch, "the provider must see the replacement search with the committed dice");
        received = roll;
        return new Response(null, { status: 503 });
      });
      assert.ok(received, `the provider must fail after the GM sees dice; drew ${draws}, pause: ${table.humanView().pauseReason}`);
      assert.equal(received.id, damage.id);
      assert.deepEqual(received.groups.map(({ faces }) => faces), damage.groups.map(() => Array<number>(4).fill(1000)));
      assert.equal(received.total, 12_001);
      assert.equal(draws, 12);
      assert.equal(table.humanView().floor, "paused");
      assert.deepEqual((await player.snapshot()).transcript, []);
      assert.deepEqual((await store.pending()).map((work) => work.id), [id]);
      const operations = await store.operations(id);
      assert.equal(operations.length, 1, "the roll must be in the real operation journal");
      return { received, operations };
    }, limits);

    const attempts: { calls: number; pauseReason?: string }[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const finished = await play(root, cast.provider, async ({ table, store, player }) => {
        assert.equal(table.humanView().floor, "paused");
        await table.resume();
        let calls = 0;
        await cast.turn(table, "gm", (tool, input, bytes) => {
          calls++;
          assert.equal(tool, "gm_turn");
          const roll = results(input, bytes).find(({ call }) => call.name === "roll_dice")?.result.diceRoll;
          assert.deepEqual(roll, interrupted.received, "the resumed GM must get the same dice without asking to roll");
          return completion(tool, [{ name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }] }]);
        });
        assert.equal(draws, 12, "resuming cannot draw new dice");
        assert.deepEqual(await store.operations(id), interrupted.operations);
        const snapshot = await player.snapshot();
        attempts.push({ calls, pauseReason: table.humanView().pauseReason });
        if (snapshot.floor === "paused") return false;
        assert.ok(calls > 0);
        assert.equal(snapshot.floor, "human");
        assert.deepEqual(snapshot.transcript.map(({ text }) => text), [observation]);
        assert.deepEqual(await store.pending(), []);
        return true;
      }, limits);
      if (finished) return;
    }
    assert.fail(`the durable roll stranded the pending turn across two reopens: ${JSON.stringify(attempts)}`);
  }), timeout);

linuxTest("a live world page leaves room for both auxiliary dice and the accepted check", () =>
  adventure(async (root) => {
    const contextTokens = 5_700;
    const outputTokens = 512;
    const cast = scriptedProvider({ contextTokens, outputTokens });
    const nativeDice = Array.from({ length: 6 }, (_, index) => ({ label: `glyph-${index + 1}`, sides: 10 }));
    let draws = 0;
    const system = await diceSystem(root, () => { draws++; return 0.5; }, nativeDice);
    const heading = "Cabinet ledger";
    const note = `${heading}: the hinge is brass.\n${"記".repeat(1_200)}`;
    const damage = {
      name: "roll_dice", id: "splinter-damage", groups: [{ count: 2, sides: 6, modifier: 3 }],
    } satisfies Tool;
    const observation = "The latch gives and brass splinters fly.";
    const prompt = z.object({
      results: z.array(z.object({
        call: z.object({ name: z.string() }),
        result: z.object({
          matches: z.array(z.object({ id: z.string() })).optional(),
          text: z.string().optional(),
          nextOffset: z.number().optional(),
          diceRoll: z.object({
            id: z.string(), groups: z.array(z.object({ faces: z.array(z.number()) })), total: z.number(),
          }).optional(),
          roll: z.object({ check: z.string(), dice: z.array(z.object({ label: z.string(), value: z.number() })) }).optional(),
        }),
      })),
    });

    await play(root, cast.provider, async (game) => {
      const { table, player, store } = game;
      await request(table, "file-cabinet-ledger", { kind: "wait" });
      await cast.batch(table, "gm_turn", [{ name: "update_world", text: note }, { name: "handoff" }]);
      const { check, acceptance } = await acceptedCheck(game, cast);
      assert.equal(draws, 0);

      const rounds: string[] = [];
      await cast.turn(table, "gm", (tool, input, bytes) => {
        assert.ok(bytes + outputTokens <= contextTokens, "each provider request must fit the narrow model context");
        if (tool === "save_continuity") return completion(tool, "The ledger describes the cabinet hinge.");
        assert.equal(tool, "gm_turn");
        const { results } = prompt.parse(JSON.parse(input.slice(input.lastIndexOf("\n") + 1)));
        const byTool = (name: string) => results.find(({ call }) => call.name === name)?.result;
        const page = byTool("read_world");
        if (!page) {
          const search = byTool("search_world");
          if (!search) {
            rounds.push("search");
            return completion(tool, [{ name: "search_world", query: heading }]);
          }
          const id = search.matches?.[0]?.id;
          assert.ok(id, "the search must locate the test-owned world note");
          rounds.push("mixed query");
          return completion(tool, [{ name: "read_world", id }, damage]);
        }
        assert.ok(typeof page.text === "string", "the world read must have page text");
        assert.ok(page.text.startsWith(heading));
        assert.ok(page.nextOffset !== undefined, "the world read must have a continuation");
        assert.equal(page.nextOffset, page.text.length);
        assert.equal(page.text, note.slice(0, page.nextOffset));
        assert.ok(page.nextOffset < note.length, "the world read must be a partial page");
        assert.deepEqual(byTool("roll_dice")?.diceRoll, { id: damage.id, groups: [{ faces: [4, 4] }], total: 11 });
        const rolled = byTool("roll_check")?.roll;
        if (!rolled) {
          rounds.push("auxiliary receipt");
          return completion(tool, [{ name: "roll_check", id: check }]);
        }
        assert.deepEqual(rolled, { check, dice: nativeDice.map(({ label }) => ({ label, value: 6 })) });
        rounds.push("both receipts");
        return completion(tool, [{
          name: "adjudicate", request: acceptance, observations: [{ to: "kael", text: observation }],
        }]);
      });

      assert.deepEqual(rounds, ["search", "mixed query", "auxiliary receipt", "both receipts"],
        `expected the mixed read and both dice receipts; drew ${draws}, pause: ${table.humanView().pauseReason}`);
      assert.equal(draws, 2 + nativeDice.length, "the engine must draw each auxiliary and native die once");
      assert.equal((await store.operations(acceptance)).length, 2);
      assert.deepEqual(await store.pending(), []);
      const snapshot = await player.snapshot();
      assert.equal(snapshot.floor, "human");
      assert.equal(snapshot.transcript.at(-1)?.text, observation);
    }, system);
  }), timeout);

const narrowContext = 4_096;
const reservedOutput = 512;
const reflectionGlyphs = Array.from({ length: 480 }, (_, index) =>
  String.fromCodePoint(0x4e00 + index, 0x1f300 + index)).join("");
const privateInscription = `🧭 At the start: a basil seal.\n${reflectionGlyphs}\n🔑 At the end: a cedar key.`;
const laterObservation = "🕯 After you finish reading, the lantern goes out.";
const caldrisSecret = "My private suspicions concern a silver spider.";
const reflectionFacts = [
  ["🧭", "basil seal recorded"],
  ["🔑", "cedar key recorded"],
  ["🕯", "lantern went out"],
] as const;

function checkReflectionInput(input: string, wireBytes: number) {
  assert.ok(wireBytes + reservedOutput <= narrowContext, "every actual provider request must fit the wire budget");
  assert.ok(!input.includes("\uFFFD"), "fragment boundaries must not corrupt UTF-8");
  assert.ok(!input.includes(caldrisSecret), "GM reflection must not see Caldris's journal");
}

async function seedInscription({ table }: Game, cast: Cast) {
  const id = await request(table, "read-inscription", { kind: "say", text: "Read me the whole inscription." });
  await cast.batch(table, "gm_turn", [
    { name: "adjudicate", request: id, observations: [
      { to: "kael", text: privateInscription }, { to: "kael", text: laterObservation },
    ] },
    { name: "invite", character: "caldris" },
  ]);
  await cast.batch(table, "character_turn", [{ name: "remember", text: caldrisSecret }], (input) => {
    for (const [marker] of reflectionFacts) assert.ok(!input.includes(marker));
  });
}

for (const initialContext of [narrowContext, 8_192]) {
  linuxTest(`GAME-04: progressive reflection recovers a private UTF-8 observation saved at ${initialContext} tokens`, () =>
    adventure(async (root) => {
      const seed = scriptedProvider({ contextTokens: initialContext, outputTokens: reservedOutput });
      const cast = initialContext === narrowContext ? seed
        : scriptedProvider({ contextTokens: narrowContext, outputTokens: reservedOutput });
      const glyphs = new Set(reflectionGlyphs);
      const intent = { kind: "say", text: "Tell me what I should remember." } as const;
      const key = "revisit-inscription";
      const gmNotes = { kind: "gm-notes" } as const;
      async function interrupt({ table, player, store }: Game) {
        const { transcript } = await player.snapshot();
        const notes = await store.readMarkdown(gmNotes, { role: "gm" });
        assert.deepEqual(transcript.map(({ text }) => text), [privateInscription, laterObservation]);
        const id = await request(table, key, intent);
        let gotFragment = false;
        let interrupted = false;
        await cast.turn(table, "gm", (tool, input, wireBytes) => {
          checkReflectionInput(input, wireBytes);
          if (gotFragment) {
            interrupted = true;
            return new Response(null, { status: 503 });
          }
          assert.equal(tool, "save_continuity", "the oversized record needs reflection before adjudication");
          gotFragment = [...input].some((character) => glyphs.has(character));
          return completion("save_continuity", "Tentative reflection.");
        });
        const paused = await player.snapshot();
        assert.equal(paused.floor, "paused");
        assert.deepEqual(paused.transcript, transcript);
        assert.deepEqual((await store.pending()).map((work) => work.id), [id]);
        assert.equal(await store.readMarkdown(gmNotes, { role: "gm" }), notes);
        return { id, transcript, interrupted };
      }
      const inPlace = await play(root, seed.provider, async (game) => {
        await seedInscription(game, seed);
        if (initialContext === narrowContext) return interrupt(game);
      });
      const { id, transcript, interrupted } = inPlace ?? await play(root, cast.provider, interrupt);

      await play(root, cast.provider, async ({ table, player, store }) => {
        assert.deepEqual((await player.snapshot()).transcript, transcript);
        assert.equal(await request(table, key, intent), id, "retry must use the same durable request");
        await table.resume();
        const seen = new Set<string>();
        const facts = new Set<string>();
        let fragmentRequests = 0;
        let reflectedFragment = false;
        const outcome = "You now know how to find the cedar key.";
        await cast.turn(table, "gm", (tool, input, wireBytes) => {
          checkReflectionInput(input, wireBytes);
          assert.ok(!input.includes("Tentative reflection."), "failed reflection was not committed");
          let hasGlyphs = false;
          for (const character of input) {
            if (!glyphs.has(character)) continue;
            seen.add(character);
            hasGlyphs = true;
          }
          for (const [marker, fact] of reflectionFacts) if (input.includes(marker)) facts.add(fact);
          if (hasGlyphs) fragmentRequests++;
          if (tool === "save_continuity") {
            reflectedFragment ||= hasGlyphs;
            return completion("save_continuity", [...facts].join("; ") || "Inscription fragment noted.");
          }
          assert.equal(tool, "gm_turn");
          assert.ok(input.includes(intent.text));
          for (const [marker, fact] of reflectionFacts) {
            assert.ok(input.includes(marker) || input.includes(fact), `adjudication is missing ${fact}`);
          }
          return completion("gm_turn", [
            { name: "adjudicate", request: id, observations: [{ to: "kael", text: outcome }] },
            { name: "invite", character: "caldris" },
          ]);
        });
        const snapshot = await player.snapshot();
        assert.deepEqual(snapshot.transcript.map(({ text }) => text), [privateInscription, laterObservation, outcome],
          `retry must adjudicate once, not pause: ${table.humanView().pauseReason ?? "no pause reason"}`);
        assert.ok(interrupted, "the first activation must reach an injected failure after a partial reflection");
        assert.ok(reflectedFragment && fragmentRequests >= 2, "the oversized single observation must reach reflection in bounded pieces");
        assert.deepEqual([...seen], [...glyphs], "every original code point must reach the provider in source order");
        assert.deepEqual(await store.pending(), []);

        await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind: "wait" } }], (input) => {
          assert.ok(input.includes(caldrisSecret));
          assert.ok(![...input].some((character) => glyphs.has(character)), "another character must not receive the inscription");
          for (const [marker, fact] of reflectionFacts) assert.ok(!input.includes(marker) && !input.includes(fact));
        });
        assert.equal(table.humanView().floor, "human");
        assert.deepEqual((await player.snapshot()).transcript, snapshot.transcript);
      });
    }), timeout);
}

linuxTest("an NPC intent that cannot fit the GM context never becomes durable work", () => adventure(async (root) => {
  const cast = scriptedProvider({ contextTokens: narrowContext, outputTokens: 768 });
  await play(root, cast.provider, async ({ table, store, player }) => {
    const oversized = {
      kind: "perform_action", text: `I inspect${" page".repeat(Math.floor(narrowContext * 3 / 25))}`,
    } as const;
    assert.equal((await submit(table, "oversized-human-control", oversized)).ok, false,
      "the same intent from the human must exceed the configured GM budget");
    await invite(table, cast);
    const waitTranscript = (await player.snapshot()).transcript.map(({ text }) => text);

    const compact = { kind: "perform_action", text: "I check the cabinet latch." } as const;
    let proposals = 0;
    await cast.turn(table, "caldris", (tool) => {
      assert.equal(tool, "character_turn");
      return completion("character_turn", [{ name: "intent", intent: proposals++ === 0 ? oversized : compact }]);
    });
    assert.ok(proposals >= 1, "the oversized proposal must reach the real SDK dispatch");
    if (proposals === 1) {
      assert.deepEqual(await store.pending(), [], "an impossible GM request must not enter the journal");
      assert.deepEqual(table.inspect().pending, []);
      if (table.humanView().floor === "paused") await table.resume();
      if (table.humanView().floor === "human") assert.ok((await submit(table, "retry-npc", { kind: "continue" })).ok);
      await cast.batch(table, "character_turn", [{ name: "intent", intent: compact }]);
    }
    const pending = table.inspect().pending;
    assert.deepEqual(pending.map(({ from, intent }) => ({ from, intent })), [{ from: "caldris", intent: compact }]);
    assert.deepEqual((await store.pending()).map(({ id }) => id), [pending[0].id]);
    const observation = "You hear the latch click.";
    await cast.batch(table, "gm_turn", [{
      name: "adjudicate", request: pending[0].id, observations: [{ to: "kael", text: observation }],
    }], (input) => assert.ok(input.includes(compact.text)));
    assert.deepEqual((await player.snapshot()).transcript.map(({ text }) => text), [...waitTranscript, observation]);
    assert.deepEqual(await store.pending(), []);
  });
}), timeout);

linuxTest("downsized continuity refolds before retrying a whole textless Wait record", () => adventure(async (root) => {
  const wide = scriptedProvider({ contextTokens: 8_192, outputTokens: reservedOutput });
  const oldestWait = await play(root, wide.provider, async ({ table }) => {
    const id = await request(table, "first-wait", { kind: "wait" });
    await wide.batch(table, "gm_turn", [{ name: "handoff" }]);
    const recorded = table.inspect().requests.find((entry) => entry.id === id);
    assert.ok(recorded?.intent.kind === "wait");
    return JSON.stringify(recorded);
  });
  const firstFact = "The basil seal belongs to the archivist.";
  const lastFact = "The cedar key is under the lectern.";
  const padding = " Owner's marginal notes.".repeat(Math.ceil(narrowContext / " Owner's marginal notes.".length));
  // A long owner-edited continuity note is valid in the wide game.
  await writeFile(join(root, "gm", "notes.md"), `${firstFact}${padding}\n${lastFact}`);
  await play(root, wide.provider, async ({ table }) => {
    await request(table, "second-wait", { kind: "wait" });
    await wide.batch(table, "gm_turn", [{ name: "handoff" }], (input) => {
      assert.ok(input.includes(firstFact) && input.includes(lastFact));
      assert.ok(input.includes(oldestWait));
    });
  });

  const cast = scriptedProvider({ contextTokens: narrowContext, outputTokens: reservedOutput });
  await play(root, cast.provider, async ({ table, player, store }) => {
    const waitTranscript = (await player.snapshot()).transcript.map(({ text }) => text);
    const current = "I turn toward the lectern.";
    const id = await request(table, "leave-the-wait", { kind: "say", text: current });
    const observation = "You reach the lectern.";
    const facts = new Set<string>();
    let refolded = false;
    let wholeWaitSeen = false;
    await cast.turn(table, "gm", (tool, input, wireBytes) => {
      assert.ok(wireBytes + reservedOutput <= narrowContext);
      if (refolded && input.includes(oldestWait)) wholeWaitSeen = true;
      if (tool === "save_continuity") {
        for (const fact of [firstFact, lastFact]) if (input.includes(fact)) facts.add(fact);
        refolded = facts.size === 2;
        return completion("save_continuity", [...facts].join(" ") || "Owner notes reviewed.");
      }
      assert.equal(tool, "gm_turn");
      assert.ok(input.includes(current) && input.includes(firstFact) && input.includes(lastFact));
      return completion("gm_turn", [{ name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }] }]);
    });
    assert.ok(refolded, `the old continuity must be refolded: ${table.humanView().pauseReason ?? "no pause reason"}`);
    assert.ok(wholeWaitSeen, "a historical Wait must remain available after refolding, without trying to split nonexistent text");
    assert.deepEqual((await player.snapshot()).transcript.map(({ text }) => text), [...waitTranscript, observation]);
    assert.deepEqual(await store.pending(), []);
  });
}), timeout);

linuxTest("editing a character journal and continuity together does not skip the new journal", () => adventure(async (root) => {
  const cast = scriptedProvider({ contextTokens: narrowContext, outputTokens: reservedOutput });
  const oldNote = "Previous summary: the spy wore a bronze mask.";
  const oldEntries = Array.from({ length: 3 }, (_, index) => `Old journal entry ${index + 1}: ${" lined margin".repeat(70)}`);
  await play(root, cast.provider, async ({ table, store }) => {
    await invite(table, cast, "invite-to-write-journal");
    await cast.batch(table, "character_turn", oldEntries.map((text) => ({ name: "remember" as const, text })));
    await invite(table, cast, "invite-to-reflect");
    let reflectedJournal = false;
    await cast.turn(table, "caldris", (tool, input) => {
      if (tool === "save_continuity") {
        reflectedJournal ||= oldEntries.some((entry) => input.includes(entry));
        return completion("save_continuity", oldNote);
      }
      assert.equal(tool, "character_turn");
      assert.ok(input.includes(oldNote));
      return completion("character_turn", [{ name: "intent", intent: { kind: "wait" } }]);
    });
    assert.ok(reflectedJournal, "the original continuity must have consumed source journal entries");
    assert.equal(await store.readMarkdown({ kind: "character-memory", owner: "caldris", id: "continuity" },
      { role: "character", character: "caldris" }), oldNote);
  });

  const newJournal = "Owner correction: I found the map in a violet vase.";
  const newNote = "Replacement continuity: the spy wore a paper mask.";
  const character = join(root, "characters", "caldris");
  await Promise.all([
    writeFile(join(character, "journal.md"), newJournal),
    writeFile(join(character, "memories", "continuity.md"), newNote),
  ]);
  await play(root, cast.provider, async ({ table }) => {
    await invite(table, cast, "invite-after-edit");
    await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind: "wait" } }], (input) => {
      assert.ok(input.includes(newNote), "the owner-edited continuity must reach the character");
      assert.ok(input.includes(newJournal), "the old watermark must not cover a replacement journal entry");
      assert.ok(!input.includes(oldNote) && !input.includes("Old journal entry"));
    });
    assert.equal(table.humanView().floor, "human");
  });
}), timeout);

const memoryContext = 8_192;
const memoryOutput = 512;
const memoryLimits = { contextTokens: memoryContext, outputTokens: memoryOutput };
// These cases stress the 6,912-byte cast context per call, not the total exchange
// token/elapsed limits. The scripted provider independently meters each response.
const memoryExchange = { tokenBudget: 65_536, elapsedBudgetMs: 2 * timeout };
const memoryJournal = { kind: "character-journal", owner: "caldris" } as const;
const memoryOwner = { role: "character", character: "caldris" } as const;
const memoryQueryContext = z.object({
  results: z.array(z.object({
    call: z.object({ name: z.string(), id: z.string().optional(), offset: z.number().optional() }),
    result: z.object({
      ok: z.literal(true),
      matches: z.array(z.object({ id: z.string(), excerpt: z.string() })).optional(),
      text: z.string().optional(),
      nextOffset: z.number().optional(),
      memory: z.array(z.string()).optional(),
    }),
  })),
});

function memoryResults(input: string, wireBytes: number) {
  assert.ok(wireBytes + memoryOutput <= memoryContext, "memory queries must fit the actual provider wire budget");
  // The fixture joins the system instructions and the JSON user message with a newline.
  return memoryQueryContext.parse(JSON.parse(input.slice(input.lastIndexOf("\n") + 1))).results;
}

linuxTest("MEM-01: repeated private reads reach the last page and commit under the provider context cap", () =>
  adventure(async (root) => {
    const cast = scriptedProvider(memoryLimits);
    const lateFact = "The ivory key is in the western lantern.";
    const journal = `Lampkeeper ledger.\n${"Filed and checked. ".repeat(480)}\n${lateFact}`;
    const proof = `Recovered from the last page: ${lateFact}`;
    await play(root, cast.provider, async () => {});
    await writeFile(join(root, "characters", "caldris", "journal.md"), journal);

    await play(root, cast.provider, async ({ table, store }) => {
      await invite(table, cast, "read-oversized-journal");
      let id: string | undefined;
      let cursor = 0;
      let pages = 0;
      let tail = "";
      await cast.turn(table, "caldris", (tool, input, wireBytes) => {
        if (tool === "save_continuity") {
          assert.ok(wireBytes + memoryOutput <= memoryContext);
          return completion(tool, "I keep a lampkeeper ledger.");
        }
        assert.equal(tool, "character_turn");
        const latest = memoryResults(input, wireBytes).at(-1);
        if (!latest) {
          assert.equal(id, undefined, "a continued query must carry its result");
          return completion(tool, [{ name: "search_memory", query: "Lampkeeper ledger" }]);
        }
        if (latest.call.name === "search_memory") {
          assert.equal(id, undefined);
          id = latest.result.matches?.[0]?.id;
          assert.ok(id);
          return completion(tool, [{ name: "read_memory", id }]);
        }

        assert.equal(latest.call.name, "read_memory");
        assert.ok(id);
        assert.equal(latest.call.offset ?? 0, cursor, "the most recently requested page must be available");
        const { text, nextOffset } = latest.result;
        assert.ok(text, "each page must advance through the journal");
        assert.equal(text, journal.slice(cursor, cursor + text.length));
        cursor += text.length;
        pages++;
        tail = (tail + text).slice(-lateFact.length);
        if (nextOffset !== undefined) {
          assert.equal(nextOffset, cursor, "page offsets must advance without gaps");
          return completion(tool, [{ name: "read_memory", id, offset: nextOffset }]);
        }
        assert.equal(cursor, journal.length);
        assert.equal(tail, lateFact);
        return completion(tool, [{ name: "remember", text: `Recovered from the last page: ${tail}` }]);
      });
      assert.equal(table.humanView().floor, "human",
        `expected to finish the journal; stopped after ${pages} pages: ${table.humanView().pauseReason}`);
      assert.ok(pages > 1, "the check must exercise repeated query rounds");
      assert.ok((await store.readMarkdown(memoryJournal, memoryOwner))?.endsWith(proof));
    }, memoryExchange);
  }), timeout);

for (const query of ["search_memory", "recall"] as const) {
  linuxTest(`MEM-01: ${query} returns useful bounded data for a broad multibyte journal`, () => adventure(async (root) => {
    const cast = scriptedProvider(memoryLimits);
    const seed = scriptedProvider({ ...memoryLimits, contextTokens: 16_384 });
    const entries = Array.from({ length: 12 }, (_, index) => `Archive ${index}: ${"密".repeat(220)}`);
    const proof = `I reviewed the ${query} result.`;
    // Keep distinct entries so a broad search exercises many maximum-size excerpts.
    await play(root, seed.provider, async ({ table }) => {
      await invite(table, seed, "seed-multibyte-journal");
      await seed.batch(table, "character_turn", entries.map((text) => ({ name: "remember", text })));
    });

    await play(root, cast.provider, async ({ table, store }) => {
      await invite(table, cast, `try-${query}`);
      let sawResult = false;
      await cast.turn(table, "caldris", (tool, input, wireBytes) => {
        if (tool === "save_continuity") {
          assert.ok(wireBytes + memoryOutput <= memoryContext);
          return completion(tool, "I keep several archive notes.");
        }
        assert.equal(tool, "character_turn");
        const result = memoryResults(input, wireBytes).at(-1);
        if (!result) {
          return completion(tool, [query === "search_memory" ? { name: query, query: "密" } : { name: query }]);
        }
        assert.equal(result.call.name, query);
        const texts = query === "search_memory" ? result.result.matches?.map(({ excerpt }) => excerpt) : result.result.memory;
        assert.ok(texts?.some((text) => text.includes("密")), "the model must receive at least one matching excerpt or note");
        assert.ok(Buffer.byteLength(JSON.stringify(texts)) < Buffer.byteLength(JSON.stringify(entries)),
          "the model must not receive the whole multibyte journal as a query result");
        sawResult = true;
        return completion(tool, [{ name: "remember", text: proof }]);
      });
      assert.equal(table.humanView().floor, "human", `query must not strand the turn: ${table.humanView().pauseReason}`);
      assert.ok(sawResult);
      assert.ok((await store.readMarkdown(memoryJournal, memoryOwner))?.endsWith(proof));
    }, memoryExchange);
  }), timeout);
}

linuxTest("MEM-02: tool-budget pauses preserve the latest private page across reopen without replaying writes", () =>
  adventure(async (root) => {
    const cast = scriptedProvider(memoryLimits);
    const limits = { ...memoryExchange, toolCallBudget: 3 };
    const fact = "The spare lantern is in the eastern staircase.";
    const journal = `Caretaker ledger.\n${"Filed and checked. ".repeat(325)}\n${fact}`;
    const proof = `I recovered this from the last page: ${fact}`;
    const discarded = "This over-budget draft must never be published.";
    await play(root, cast.provider, async () => {}, limits);
    await writeFile(join(root, "characters", "caldris", "journal.md"), journal);

    const pages = new Map<number, number>();
    let frontier = 0;
    let finalProposals = 0;
    let pauses = 0;
    let finished = false;
    for (let attempt = 0; attempt < 8 && !finished; attempt++) {
      // Close the store and provider between attempts. The next agent must
      // get its cursor from durable reads, not from the previous SDK session.
      finished = await play(root, cast.provider, async ({ table, store }) => {
        if (attempt === 0) {
          await invite(table, cast, "read-ledger-across-reopens");
        } else {
          assert.equal(table.humanView().floor, "paused");
          await table.resume();
          assert.equal(table.humanView().floor, "table");
        }
        await cast.turn(table, "caldris", (tool, input, wireBytes) => {
          if (tool === "save_continuity") {
            assert.ok(wireBytes + memoryOutput <= memoryContext);
            return completion(tool, "I keep a caretaker ledger.");
          }
          assert.equal(tool, "character_turn");
          const latest = memoryResults(input, wireBytes).at(-1);
          if (!latest || latest.call.name === "search_memory") {
            assert.equal(attempt, 0, "reopening must not restart the search or first page");
            if (!latest) return completion(tool, [{ name: "search_memory", query: "Caretaker ledger" }]);
            const id = latest.result.matches?.[0]?.id;
            assert.ok(id);
            return completion(tool, [{ name: "read_memory", id }]);
          }

          assert.equal(latest.call.name, "read_memory");
          const { id, offset = 0 } = latest.call;
          const { text, nextOffset } = latest.result;
          assert.ok(id && text);
          const end = offset + text.length;
          assert.equal(text, journal.slice(offset, end));
          if (pages.has(offset)) {
            assert.equal(end, frontier, "only the latest completed page may be replayed");
          } else {
            assert.equal(offset, frontier, "paging must advance without gaps");
            pages.set(offset, end);
            frontier = end;
          }
          if (nextOffset !== undefined) {
            assert.equal(nextOffset, end);
            return completion(tool, [{ name: "read_memory", id, offset: nextOffset }]);
          }
          assert.equal(end, journal.length);
          if (finalProposals++ === 0) {
            // A final batch deliberately larger than the fresh tool budget
            // must roll back any writes it executes before hitting the cap.
            return completion(tool, [
              { name: "remember", text: discarded },
              { name: "remember", text: proof },
              { name: "remember", text: discarded },
              { name: "intent", intent: { kind: "wait" } },
            ]);
          }
          return completion(tool, [{ name: "remember", text: proof }]);
        });

        const saved = await store.readMarkdown(memoryJournal, memoryOwner);
        if (table.humanView().floor === "paused") {
          assert.match(table.humanView().pauseReason ?? "", /tool call budget/i);
          assert.equal(saved, journal, "paused drafts cannot publish a journal write");
          pauses++;
          return false;
        }
        assert.equal(table.humanView().floor, "human");
        assert.equal(saved, `${journal}\n\n${proof}`);
        return true;
      }, limits);
    }

    assert.ok(finished, `paging stalled at ${frontier} after ${pauses} tool-budget pauses`);
    assert.ok(pauses >= 2 && pages.size >= 4, "exercise multiple resumptions and more than one exchange of page reads");
    assert.equal(finalProposals, 2, "the rejected draft must be proposed again before any write commits");
    await play(root, cast.provider, async ({ table, store }) => {
      assert.equal(await table.step(), null, "the committed activation must not run again");
      assert.equal(await store.readMarkdown(memoryJournal, memoryOwner), `${journal}\n\n${proof}`);
    }, limits);
  }), timeout);

linuxTest("MEM-02: mixed sheet and journal reads leave budget to advance after reopening", () =>
  adventure(async (root) => {
    const cast = scriptedProvider(memoryLimits);
    const limits = { ...memoryExchange, toolCallBudget: 2 };
    const sheet = "Caldris is the annex watchkeeper.";
    const fact = "The annex key is inside the empty tripwire spool.";
    const journal = `Annex patrol ledger.\n${"Rechecked. ".repeat(345)}\n${fact}`;
    const proof = `I finished reading the annex ledger: ${fact}`;
    await play(root, cast.provider, async () => {});
    const directory = join(root, "characters", "caldris");
    await Promise.all([
      writeFile(join(directory, "journal.md"), journal),
      writeFile(join(directory, "character.md"), sheet),
    ]);

    // Find the record in an earlier turn so the mixed query starts with two
    // available calls, without having to guess an opaque ID.
    const recordId = await play(root, cast.provider, async ({ table }) => {
      await invite(table, cast, "locate-annex-ledger");
      let id: string | undefined;
      await cast.turn(table, "caldris", (tool, input, wireBytes) => {
        if (tool === "save_continuity") return completion(tool, "I keep an annex patrol ledger.");
        assert.equal(tool, "character_turn");
        const [result] = memoryResults(input, wireBytes);
        if (!result) return completion(tool, [{ name: "search_memory", query: "Annex patrol ledger" }]);
        id = result.result.matches?.[0]?.id;
        return completion(tool, [{ name: "intent", intent: { kind: "wait" } }]);
      });
      assert.ok(id);
      assert.equal(table.humanView().floor, "human");
      return id;
    }, memoryExchange);

    let frontier = 0;
    let mixedResultsSeen = false;
    let stalledResumes = 0;
    let finished = false;
    for (let attempt = 0; attempt < 8 && !finished; attempt++) {
      const previousFrontier = frontier;
      finished = await play(root, cast.provider, async ({ table, store }) => {
        if (attempt === 0) {
          await request(table, "invite-annex-watchkeeper", { kind: "wait" });
          await cast.batch(table, "gm_turn", [{ name: "invite", character: "caldris" }, { name: "handoff" }]);
          assert.equal(table.humanView().floor, "human");
          assert.ok((await submit(table, "begin-fresh-annex-turn", { kind: "continue" })).ok);
        } else {
          assert.equal(table.humanView().floor, "paused");
          await table.resume();
        }
        await cast.turn(table, "caldris", (tool, input, wireBytes) => {
          if (tool === "save_continuity") return completion(tool, "I keep an annex patrol ledger.");
          assert.equal(tool, "character_turn");
          const results = memoryResults(input, wireBytes);
          if (!results.length) {
            assert.equal(attempt, 0, "resume must not restart the mixed query from scratch");
            return completion(tool, [
              { name: "read_character", character: "caldris" }, { name: "read_memory", id: recordId },
            ]);
          }
          const page = results.find(({ call }) => call.name === "read_memory");
          assert.ok(page, "the journal page must survive replay");
          if (!mixedResultsSeen) {
            const character = results.find(({ call }) => call.name === "read_character");
            assert.equal(character?.result.text, sheet, "the first mixed batch must return the authorized sheet and journal page");
            mixedResultsSeen = true;
          }
          const offset = page.call.offset ?? 0;
          const { text, nextOffset } = page.result;
          assert.ok(text);
          assert.equal(text, journal.slice(offset, offset + text.length));
          assert.ok(offset <= frontier, "paging must not skip over unread text");
          frontier = Math.max(frontier, offset + text.length);
          if (nextOffset !== undefined) {
            assert.equal(nextOffset, offset + text.length);
            return completion(tool, [{ name: "read_memory", id: recordId, offset: nextOffset }]);
          }
          assert.equal(frontier, journal.length);
          return completion(tool, [{ name: "remember", text: proof }]);
        });

        const saved = await store.readMarkdown(memoryJournal, memoryOwner);
        if (table.humanView().floor === "paused") {
          assert.match(table.humanView().pauseReason ?? "", /tool call budget/i);
          assert.equal(saved, journal, "a suspended activation cannot commit a write");
          return false;
        }
        assert.equal(table.humanView().floor, "human");
        assert.equal(saved, `${journal}\n\n${proof}`);
        return true;
      }, limits);

      stalledResumes = !finished && attempt > 0 && frontier === previousFrontier ? stalledResumes + 1 : 0;
      assert.ok(stalledResumes < 3, `replayed mixed reads exhausted three fresh tool budgets at offset ${frontier}`);
    }
    assert.ok(finished && mixedResultsSeen, "the mixed read must reach a committed final write across reopens");
    await play(root, cast.provider, async ({ table, store }) => {
      assert.equal(await table.step(), null);
      assert.equal(await store.readMarkdown(memoryJournal, memoryOwner), `${journal}\n\n${proof}`);
    }, limits);
  }), timeout);
