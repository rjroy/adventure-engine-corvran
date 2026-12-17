import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlayerCommand, PlayerEvent, PlayerSnapshot } from "@corvran/shared";
import { z } from "zod";
import { temporaryProviderPause } from "../../src/activation-pause";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import { openGame, type GameTable, type OpenGameOptions } from "../../src/game";
import { loadGame, publish, type GameRecord } from "../../src/game/checkpoint";
import { openStore, type Store } from "../../src/storage";
import { openTable, SYSTEM_MANIFEST, type HumanIntent, type Tool } from "../../src/table";
import { completion, scriptedProvider } from "./provider-fixture";

const linuxTest = test.skipIf(process.platform !== "linux");
const timeout = 90_000;
type Cast = ReturnType<typeof scriptedProvider>;
type Game = Awaited<ReturnType<typeof openGame>> & { store: Store };
type FixtureOptions = Partial<Pick<OpenGameOptions,
  "system" | "participants" | "packageDirectories" | "random" | "world" |
  "activationBudget" | "elapsedBudgetMs" | "resolutionBudgetMs" | "onActivation">>;

const adventureID = "regression-library";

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
      adventureID,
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

async function playerCommand(player: Game["player"], key: string, intent: PlayerCommand["intent"]) {
  const { sceneRevision } = await player.snapshot();
  return player.submit({ key, expectedRevision: sceneRevision, intent });
}

async function atPlayerBoundary(player: Game["player"], after: number) {
  for await (const event of player.events(after, AbortSignal.timeout(20_000))) {
    if (event.kind === "state" && event.state.floor !== "table") return player.snapshot();
  }
  assert.fail("the Game pump never reached a player boundary");
}

function unfinished(proposal: Response, onCancel: () => void, onStall?: () => void) {
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      const bytes = await proposal.text();
      controller.enqueue(new TextEncoder().encode(bytes.slice(0, bytes.indexOf("data: [DONE]"))));
    },
    pull: onStall,
    cancel: onCancel,
  }), { headers: proposal.headers });
}

async function withActivationDeadline(budgetMs: number, run: (expire: () => void) => Promise<void>) {
  const schedule = globalThis.setTimeout;
  let fire: (() => void) | undefined;
  let expired = false;
  // Leave worker and transport timers alone. Drive the Table's real timeout
  // callback only after the provider starts to stall, not during worker boot.
  using deadline = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(schedule, {
    apply(target, _receiver, args: Parameters<typeof setTimeout>) {
      const [callback, delay] = args;
      const timer = target(...args);
      if (delay === budgetMs && typeof callback === "function") {
        fire = () => {
          clearTimeout(timer);
          Reflect.apply(callback, timer, args.slice(2));
        };
      }
      return timer;
    },
  }));
  await run(() => {
    if (expired) return;
    assert.ok(fire, "the Table must arm its deadline before the provider stalls");
    expired = true;
    fire();
  });
  assert.ok(expired, "the scripted stall must expire the Table deadline");
}

function turnContext(input: string) {
  return JSON.parse(input.slice(input.lastIndexOf("\n") + 1)) as unknown;
}

function resolutionGuidance(input: string, limit = 60_000) {
  const instructions = input.slice(0, input.lastIndexOf("\n"));
  const time = Number(instructions.match(/Remaining time \(ms\): (\d+)\b/)?.[1]);
  assert.ok(time > 0 && time <= limit, `the GM must see the resolution countdown, got ${time} ms`);
  assert.match(instructions, /\b(?:finish|complete|resolve)\b/i);
  assert.match(instructions, /\b(?:player|human)\b/i);
  assert.match(instructions, /\b(?:control|handoff|yield)\b/i);
  assert.match(instructions, /\b(?:skip|avoid|do not|don't|no)\b[^.\n]*\b(?:optional|NPC|invit\w*)\b/i);
  return time;
}

async function seedLegacyPause(
  store: Store, reason: "Exchange tool call budget reached" | "Exchange token budget reached",
  progress: NonNullable<GameRecord["progress"]>,
) {
  const before = await loadGame(store, adventureID, "freeform", "kael");
  assert.ok(before && before.state.floor === "table");
  const next = structuredClone(before);
  next.state.floor = "paused";
  next.state.pausedFrom = "table";
  next.state.pauseReason = reason;
  const toolPause = reason === "Exchange tool call budget reached";
  next.state.budget = { activations: 2, calls: toolPause ? 64 : 3, tokens: toolPause ? 128 : 65_537, elapsedMs: 20 };
  next.progress = progress;
  await publish(store, next, before);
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

function exchangeGuidance(input: string, activations: number) {
  const instructions = input.slice(0, input.lastIndexOf("\n"));
  assert.match(instructions, new RegExp(`Remaining activations \\(including current\\): ${activations}\\b`));
  const time = Number(instructions.match(/Remaining time \(ms\): (\d+)\b/)?.[1]);
  assert.ok(time > 0 && time <= 300_000, "instructions must show the live exchange time left in milliseconds");
  assert.match(instructions, /\b(?:finish|complete|resolve)\b/i);
  assert.match(instructions, /\b(?:return control|hand (?:back )?control|give (?:back )?control|hand ?off|yield)\b/i);
  return time;
}

function assertOperationGuidance(input: string) {
  const instructions = input.slice(0, input.lastIndexOf("\n")).split(/[.!?\n]+/);
  assert.ok(instructions.some((line) => /\bcalls\b/i.test(line) && /\bstring\b/i.test(line)),
    "role instructions must identify calls as a string");
  assert.ok(instructions.some((line) => /\bname\b/i.test(line) && /\b(?:each|every|must|requires?|required|needs?)\b/i.test(line)),
    "role instructions must say that operations require a name discriminator");
}

linuxTest("BTR-04: long GM query rounds finish without cumulative caps and count usage diagnostically", () => adventure(async (root) => {
  const modelContext = 32_768;
  const modelOutput = 512;
  const cast = scriptedProvider({ contextTokens: modelContext, outputTokens: modelOutput });
  const events: { actor: string; outcome: string; calls: number; tokens: number }[] = [];
  const calls = Array.from({ length: 22 }, (): Tool => ({ name: "read_character", character: "caldris" }));
  const usage = { promptTokens: 18_000, completionTokens: 200 };
  const observation = "The annotation names the last librarian.";
  await play(root, cast.provider, async ({ table, player, store }) => {
    const id = await request(table, "read-annotations", { kind: "perform_action", text: "I examine the annotations." });
    const times: number[] = [];
    const context = z.object({ results: z.array(z.unknown()) });
    await cast.turn(table, "gm", (tool, input, bytes) => {
      assert.equal(tool, "gm_turn");
      assert.ok(bytes + modelOutput <= modelContext, "each inference must fit the model's context");
      const { results } = context.parse(JSON.parse(input.slice(input.lastIndexOf("\n") + 1)));
      assert.equal(results.length, times.length * calls.length, "each query batch must reach the next inference");
      assertOperationGuidance(input);
      times.push(exchangeGuidance(input, 12));
      assert.ok(times.length <= 4, "the scripted resolution must be the fourth inference");
      return completion(tool, times.length <= 3 ? calls : [
        { name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }] },
        { name: "invite", character: "caldris" },
      ], { usage });
    });
    assert.equal(times.length, 4);
    assert.ok(times.every((time, index) => index === 0 || time <= times[index - 1]));
    assert.ok(times[3] < times[0], "query rounds must see the live countdown, not the activation's starting allowance");
    const diagnostics = { calls: 68, tokens: 72_800 };
    assert.deepEqual(events, [{ actor: "gm", outcome: "committed", ...diagnostics }]);
    const { activations, calls: countedCalls, tokens } = table.inspect().budget;
    assert.deepEqual({ activations, calls: countedCalls, tokens }, { activations: 1, ...diagnostics });
    assert.deepEqual(await store.pending(), []);
    assert.equal((await player.snapshot()).transcript.at(-1)?.text, observation);
    await cast.batch(table, "character_turn", [{ name: "intent", intent: { kind: "wait" } }], (input) => {
      assertOperationGuidance(input);
      assert.ok(exchangeGuidance(input, 11) <= times[0], "the next role must see the charged activation time");
    });
    assert.equal(table.humanView().floor, "human");
  }, {
    onActivation: ({ actor, outcome, calls, tokens }) => events.push({ actor, outcome, calls, tokens }),
  });
}), timeout);

linuxTest("CROSS-01: a large model can use private history above the former exchange token cap", () => adventure(async (root) => {
  const contextTokens = 500_512;
  const outputTokens = 512;
  const cast = scriptedProvider({ contextTokens, outputTokens });
  const facts = [
    ["🧭", "The archivist kept a basil seal."],
    ["🔑", "The cedar key is under the lectern."],
    ["🕯", "The lantern goes out at midnight."],
  ] as const;
  const filler = " Unsorted minutes from the archives.";
  const section = filler.repeat(Math.ceil(140_000 / filler.length));
  const privateHistory = facts.map(([marker, fact]) => `${marker} ${fact}`).join(section);
  const approach = "I approach the archivist.";
  const earlierObservation = "The archivist points toward the eastern gallery.";
  await play(root, cast.provider, async ({ table }) => {
    const id = await request(table, "approach-archivist", { kind: "perform_action", text: approach });
    await cast.batch(table, "gm_turn", [{
      name: "adjudicate", request: id, observations: [{ to: "kael", text: earlierObservation }],
    }]);
  });
  // Seed optional GM context without dozens of setup turns or an unrealistically
  // long SDK completion. An owner can edit this continuity between sessions.
  await writeFile(join(root, "gm", "notes.md"), privateHistory);

  const key = "ask-for-the-lectern";
  const intent = { kind: "say", text: "I approach the lectern." } as const;
  const observation = "You reach the lectern.";
  await play(root, cast.provider, async ({ table, player, store }) => {
    const snapshot = await player.snapshot();
    assert.deepEqual(snapshot.transcript.map(({ text }) => text), [approach, earlierObservation]);
    const id = await request(table, key, intent);
    let tokens = 0;
    await cast.turn(table, "gm", (tool, input, bytes) => {
      assert.equal(tool, "gm_turn", "history fits this model without reflection");
      assert.ok(bytes + outputTokens <= contextTokens);
      assert.ok(input.includes(intent.text));
      for (const [marker, fact] of facts) {
        assert.ok(input.includes(`${marker} ${fact}`), `adjudication must see ${fact}`);
      }
      const usage = { promptTokens: Math.ceil(bytes / 4), completionTokens: 87 };
      tokens = usage.promptTokens + usage.completionTokens;
      return completion(tool, [{
        name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }],
      }], { usage });
    });
    assert.ok(tokens > 65_536);
    assert.equal(table.inspect().budget.tokens, tokens);
    const finished = await player.snapshot();
    assert.equal(finished.floor, "human");
    assert.deepEqual(finished.transcript.map(({ text }) => text), [approach, earlierObservation, intent.text, observation]);
    assert.deepEqual(await store.pending(), []);
    assert.ok(!facts.some(([, fact]) => JSON.stringify(finished).includes(fact)), "private GM history must stay private");
  });
}), timeout);

linuxTest("CROSS-02: an unmetered long check cannot strand the game after drawing dice", () => adventure(async (root) => {
  let draws = 0;
  const system = await diceSystem(root, () => { draws++; return 0.5; }, [{ label: "amber", sides: 8 }]);
  const cast = scriptedProvider({ contextTokens: 32_768, outputTokens: 512 });
  const unmetered = { usage: false };
  const longAttempt = `I examine every mark on the cabinet: ${"查".repeat(3_000)}`;
  const longAcceptance = `I take the risk: ${"准".repeat(3_000)}`;
  const observation = "The amber catch releases.";

  await play(root, cast.provider, async ({ table, player, store }) => {
    const attempt = await request(table, "long-cabinet-attempt", { kind: "perform_action", text: longAttempt });
    await cast.turn(table, "gm", (tool, input) => {
      assert.equal(tool, "gm_turn");
      assert.ok(input.includes(longAttempt));
      return completion("gm_turn", [{
        name: "offer_check", request: attempt, difficulty: 4, stakes: "The catch could jam.",
      }], unmetered);
    });
    const check = (await player.snapshot()).activeCheck?.id;
    assert.ok(check);
    const id = await request(table, "accept-unmetered-check", {
      kind: "check_response", id: check, choice: "accept", text: longAcceptance,
    });
    let rolled = false;
    await cast.turn(table, "gm", (tool, input, bytes) => {
      if (tool === "save_continuity") return completion(tool, "The cabinet has an amber catch.", unmetered);
      assert.equal(tool, "gm_turn");
      assert.ok(bytes + 512 <= 32_768);
      assert.ok(input.includes(longAcceptance) && input.includes(longAttempt));
      if (!rolled) {
        rolled = true;
        return completion(tool, [{ name: "roll_check", id: check }], unmetered);
      }
      assert.ok(input.includes('"label":"amber","value":5'));
      return completion(tool, [{
        name: "adjudicate", request: id, observations: [{ to: "kael", text: observation }],
      }], unmetered);
    });
    const snapshot = await player.snapshot();
    assert.equal(snapshot.floor, "human");
    assert.equal(snapshot.transcript.filter(({ text }) => text === observation).length, 1);
    assert.equal(draws, 1);
    assert.deepEqual(await store.once(id, check, () => { throw new Error("the draw was not durable"); }), [5]);
    assert.deepEqual(await store.pending(), []);
  }, system);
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

linuxTest("the live player feed shows accepted inputs before their outcomes and replays them once", () => adventure(async (root) => {
  const cast = scriptedProvider();
  const turns = [
    { intent: { kind: "say", text: "The ledger belongs in the archive.", to: "caldris" }, outcome: "Caldris nods." },
    { intent: { kind: "perform_action", text: "I lift the ledger." }, outcome: "The leather cover creaks." },
    { intent: { kind: "ask_gm", text: "Who signed the last page?" }, outcome: "Only the archivist signed it." },
  ] as const;
  const { before, finished, lastCommand, lastReceipt } = await play(root, cast.provider, async ({ table, player }) => {
    const before = await player.snapshot();
    const abort = new AbortController();
    const stream = player.events(before.cursor, AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]))[Symbol.asyncIterator]();
    const live: PlayerSnapshot["transcript"][number][] = [];
    let next = stream.next();
    async function collectThrough(cursor: number) {
      for (;;) {
        const { done, value: event } = await next;
        assert.ok(!done, "the active feed must reach the snapshot cursor");
        if (event.kind === "delivery") live.push(event.delivery);
        next = stream.next();
        if (event.cursor === cursor) return;
      }
    }
    try {
      let last: { command: PlayerCommand; receipt: Awaited<ReturnType<GameTable["submit"]>> } | undefined;
      for (const { intent, outcome } of turns) {
        const ready = await player.snapshot();
        const inboxes = table.inspect().participants.map(({ participant, inbox }) => ({ id: participant.id, inbox }));
        const command = { key: intent.kind, expectedRevision: ready.sceneRevision, intent };
        // Step the GM manually so the live subscriber must see acceptance first.
        const receipt = await table.submit(command);
        assert.ok(receipt.ok && receipt.id);
        const id = receipt.id;
        const accepted = await player.snapshot();
        assert.equal(accepted.transcript.length, ready.transcript.length + 1);
        assert.deepEqual(accepted.transcript.slice(0, -1), ready.transcript);
        const echo = accepted.transcript.at(-1);
        assert.ok(echo);
        assert.equal(echo.kind, intent.kind);
        assert.equal(echo.text, intent.text);
        assert.equal(echo.request, id);
        if (echo.kind === "say") assert.equal(echo.speaker, "Kael");
        if (echo.kind === "ask_gm") assert.equal(echo.private, true);
        assert.deepEqual(accepted.memory, ready.memory);
        assert.equal(accepted.sceneRevision, ready.sceneRevision);
        assert.deepEqual(table.inspect().participants.map(({ participant, inbox }) => ({ id: participant.id, inbox })), inboxes);
        await collectThrough(accepted.cursor);
        assert.deepEqual(live, accepted.transcript.slice(before.transcript.length));
        assert.deepEqual(await table.submit(command), receipt);
        assert.deepEqual(await player.snapshot(), accepted, "the same accepted command must not publish again");

        await cast.batch(table, "gm_turn", [intent.kind === "ask_gm"
          ? { name: "answer", request: id, text: outcome }
          : { name: "adjudicate", request: id, observations: [{ to: "kael", text: outcome }] }]);
        const resolved = await player.snapshot();
        assert.equal(resolved.floor, "human");
        assert.equal(resolved.transcript.length, accepted.transcript.length + 1);
        assert.deepEqual(resolved.transcript.slice(0, -1), accepted.transcript);
        const result = resolved.transcript.at(-1);
        assert.ok(result);
        assert.equal(result.kind, intent.kind === "ask_gm" ? "answer" : "observation");
        assert.equal(result.text, outcome);
        assert.equal(result.request, id);
        assert.deepEqual(resolved.memory, ready.memory);
        assert.deepEqual(unread(table), [], "the human's input and private outcomes are not NPC deliveries");
        await collectThrough(resolved.cursor);
        assert.deepEqual(live, resolved.transcript.slice(before.transcript.length));
        last = { command, receipt };
      }
      assert.ok(last);
      const finished = await player.snapshot();
      assert.equal(new Set(live.map(({ id }) => id)).size, live.length, "inputs and outcomes must have distinct delivery IDs");
      return { before, finished, lastCommand: last.command, lastReceipt: last.receipt };
    } finally {
      abort.abort();
      await stream.return?.();
    }
  });

  await play(root, cast.provider, async ({ table, player }) => {
    assert.deepEqual(await player.snapshot(), finished);
    assert.deepEqual(await table.submit(lastCommand), lastReceipt);
    assert.deepEqual(await player.snapshot(), finished);
    const replay = await replayThrough(player, before.cursor, finished.cursor);
    assert.deepEqual(replay.flatMap((event) => event.kind === "delivery" ? [event.delivery] : []),
      finished.transcript.slice(before.transcript.length));
  });
}), timeout);

linuxTest("rejected submissions, journal entries, and controls are not player-input deliveries", () => adventure(async (root) => {
  const cast = scriptedProvider();
  await play(root, cast.provider, async ({ table, player }) => {
    const before = await player.snapshot();
    const rejected = await table.submit({
      key: "stale-dialogue", expectedRevision: before.sceneRevision + 1, intent: { kind: "say", text: "I turn back." },
    });
    assert.equal(rejected.ok, false);
    assert.deepEqual(await player.snapshot(), before);
    const note = "The ledger has a torn corner.";
    for (const intent of [
      { kind: "remember", text: note }, { kind: "recall" }, { kind: "pause" }, { kind: "resume" }, { kind: "continue" },
    ] as const) {
      assert.equal((await table.submit({ key: intent.kind, expectedRevision: before.sceneRevision, intent })).ok, true);
      assert.deepEqual((await player.snapshot()).transcript, before.transcript);
    }
    const text = "Please redraw the current scene.";
    const redrawCommand: PlayerCommand = {
      key: "redraw-control", expectedRevision: before.sceneRevision, intent: { kind: "ask_gm", text, source: "redraw" },
    };
    const redraw = await table.submit(redrawCommand);
    assert.ok(redraw.ok && redraw.id);
    assert.deepEqual((await player.snapshot()).transcript, before.transcript);
    const id = redraw.id;
    await cast.batch(table, "gm_turn", [{ name: "answer", request: id, text: "I can redraw it." }]);
    const redrawn = await player.snapshot();
    assert.deepEqual(redrawn.transcript.slice(before.transcript.length).map(({ kind }) => kind), ["answer"]);

    const question = await request(table, "typed-question", { kind: "ask_gm", text });
    const asked = await player.snapshot();
    const echo = asked.transcript.at(-1);
    assert.ok(echo?.kind === "ask_gm");
    assert.deepEqual({ text: echo.text, request: echo.request, private: echo.private },
      { text, request: question, private: true });
    await cast.batch(table, "gm_turn", [{ name: "answer", request: question, text: "I can redraw it again." }]);

    const answered = await player.snapshot();
    const wait = await request(table, "wait", { kind: "wait" });
    const waiting = await player.snapshot();
    assert.deepEqual(waiting.transcript, answered.transcript);
    assert.equal((await submit(table, "out-of-turn",
      { kind: "ask_gm", text: "Who owns the ledger?" })).ok, false);
    assert.deepEqual(await player.snapshot(), waiting);
    await cast.batch(table, "gm_turn", [{ name: "handoff" }]);
    const finished = await player.snapshot();
    assert.deepEqual(finished.memory, [...before.memory, note]);
    const feedback = briefFeedback(finished.transcript.slice(answered.transcript.length), wait);
    const events = await replayThrough(player, before.cursor, finished.cursor);
    assert.deepEqual(events.flatMap((event) => event.kind === "delivery" ? [event.delivery] : []),
      [...answered.transcript.slice(before.transcript.length), feedback]);
  });
}), timeout);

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
      assert.equal(committed.transcript[0]?.text, intent.text);
      const feedback = briefFeedback(committed.transcript.slice(1), id);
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

for (const [limit, model] of [
  ["model context", { contextTokens: 4_096 }],
  ["model input", { contextTokens: 32_768, inputTokens: 3_584 }],
] as const) {
  linuxTest(`GAME-04: mandatory ${limit} overflow rejects before acceptance and a smaller retry still plays`, () =>
    adventure(async (root) => {
      const cast = scriptedProvider({ ...model, outputTokens: 512 });
      const key = "read-the-margin";
      await play(root, cast.provider, async ({ table, player, store }) => {
        const before = await player.snapshot();
        // The text fits on its own, but not alongside the role prompt, wire
        // envelope and applicable output reserve.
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
}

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

linuxTest("BTR-02: a legacy near-limit Freeform request resumes with exchange guidance", () =>
  adventure(async (root) => {
    const contextTokens = 4_096;
    const outputTokens = 512;
    const cast = scriptedProvider({ contextTokens, outputTokens });
    const participants = [
      { id: "gm", name: "Game Master", role: "gm", controller: "agent" },
      { id: "player", name: "Player", role: "character", controller: "human", sheet: "scribe" },
    ] as const;
    const text = "x".repeat(696);
    const outcome = "The archivist acknowledges you.";
    const request = z.object({ request: z.object({ id: z.string(), intent: z.object({ text: z.string() }) }) });
    const legacy = await openTable({ system: "freeform", participants });
    // Seed a request that had already been admitted before the new guidance.
    // Do not route this setup through the current model admission check.
    const receipt = legacy.submit({ key: "say", expectedRevision: 0, intent: { kind: "say", text } });
    assert.ok(receipt.ok && receipt.id);
    const id = receipt.id;
    legacy.pause("Exchange token budget reached");
    const opened = await openStore(root);
    assert.ok(opened.status === "ready");
    try {
      await publish(opened.store, {
        version: 1, adventureID, state: legacy.inspect(), cursor: 0, continuity: [], controls: [],
      });
    } finally {
      opened.store.close();
    }

    await play(root, cast.provider, async ({ table, player, store }) => {
      assert.equal(table.humanView().floor, "paused");
      assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
      await table.resume();
      let requests = 0;
      await cast.turn(table, "gm", (tool, input, bytes, maxOutput) => {
        requests++;
        assert.equal(tool, "gm_turn");
        assert.ok(maxOutput && maxOutput <= outputTokens, "preserve the configured model output limit");
        assert.ok(bytes + maxOutput <= contextTokens, "the request with guidance must fit the actual model");
        exchangeGuidance(input, 12);
        assert.deepEqual(request.parse(JSON.parse(input.slice(input.lastIndexOf("\n") + 1))).request, {
          id, intent: { text },
        });
        return completion(tool, [{
          name: "adjudicate", request: id, observations: [{ to: "player", text: outcome }],
        }]);
      });
      assert.equal(requests, 1, "resume must resolve the original request without truncating the action");
      assert.equal(table.humanView().floor, "human");
      assert.deepEqual((await player.snapshot()).transcript.map(({ text }) => text), [outcome]);
      assert.deepEqual(await store.pending(), []);
    }, { participants, world: "" });
  }), timeout);

linuxTest("BTR-03: elapsed exhaustion automatically replays an authorized read but not an unfinished adjudication", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const world = "The archivist keeps the map in a brass cabinet.";
    const action = "I ask for the map.";
    const read = { name: "read_world" } as const;
    const proposal = "A draft outcome that must not become history.";
    const outcome = "The archivist hands over the map.";
    const context = z.object({ request: z.object({ id: z.string() }), results: z.array(z.unknown()) });
    const readResult = [{ call: read, result: { ok: true, text: world } }];
    let cancelled = false;
    const activationCalls: number[] = [];
    await play(root, cast.provider, async ({ table, player, store }) => {
      const before = await player.snapshot();
      let original: string | undefined;
      let requests = 0;
      const after = await cast.drive(async (tool, input) => {
        assert.equal(tool, "gm_turn");
        const { request, results } = context.parse(turnContext(input));
        if (++requests === 1) {
          original = request.id;
          assert.deepEqual(results, []);
          return completion(tool, [read]);
        }
        assert.equal(request.id, original);
        assert.deepEqual(results, readResult, "the retry must receive the checkpointed read immediately");
        if (requests === 2) {
          return unfinished(completion(tool, [{
            name: "adjudicate", request: request.id, world: proposal, observations: [{ to: "kael", text: proposal }],
          }]), () => { cancelled = true; });
        }
        assert.equal(requests, 3);
        assert.ok(resolutionGuidance(input) > 45_000, "the first recovery attempt gets a fresh minute, not the exhausted exchange's time");
        assert.ok(!input.includes(proposal), "the incomplete proposal must not be replayed");
        assert.equal(table.inspect().world, world);
        assert.deepEqual((await player.snapshot()).transcript.map(({ text }) => text), [action]);
        assert.deepEqual((await store.pending()).map(({ id }) => id), [original]);
        assert.equal((await playerCommand(player, "overtake", { kind: "say", text: "I leave." })).status, "conflict");
        return completion(tool, [{
          name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }],
        }]);
      }, async () => {
        assert.equal((await playerCommand(player, "find-the-map", { kind: "perform_action", text: action })).status, "accepted");
        return atPlayerBoundary(player, before.cursor);
      });
      assert.equal(requests, 3);
      assert.ok(cancelled, "the exhausted deadline must cancel the unfinished provider response");
      assert.deepEqual(activationCalls, [1, 1], "the checkpointed read must not count as a fresh call");
      assert.equal(after.floor, "human");
      assert.equal(table.inspect().world, world);
      assert.deepEqual(after.transcript.map(({ text }) => text), [action, outcome]);
      assert.ok((await replayThrough(player, before.cursor, after.cursor))
        .every((event) => event.kind !== "state" || event.state.floor !== "paused"));
      assert.deepEqual(await store.pending(), []);
    }, { world, elapsedBudgetMs: 6_000, onActivation: ({ calls }) => activationCalls.push(calls) });
  }), timeout);

linuxTest("TURN-RESOLUTION: world-only adjudication on the final activation still needs a visible outcome", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const world = "The latch releases and the hidden drawer opens.";
    const scene = "You see a folded map inside the open drawer.";
    const context = z.object({
      world: z.string(),
      request: z.object({ id: z.string() }).optional(),
      completedRequest: z.object({ id: z.string() }).optional(),
    });
    await play(root, cast.provider, async ({ player, store }) => {
      const before = await player.snapshot();
      let id: string | undefined;
      let calls = 0;
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn", "the optional character cannot replace a visible GM outcome");
        const turn = context.parse(turnContext(input));
        if (++calls === 1) {
          assert.ok(turn.request);
          id = turn.request.id;
          return completion(tool, [
            { name: "adjudicate", request: id, world },
            { name: "invite", character: "caldris" },
          ]);
        }
        assert.equal(calls, 2);
        resolutionGuidance(input);
        assert.equal(turn.request, undefined, "the adjudicated action should not run again");
        assert.equal(turn.completedRequest?.id, id);
        assert.equal(turn.world, world, "the committed world change must survive into resolution");
        return completion(tool, [{ name: "observe", to: "kael", text: scene }, { name: "handoff" }]);
      }, async () => {
        const receipt = await playerCommand(player, "open-drawer", { kind: "perform_action", text: "I open the hidden drawer." });
        assert.equal(receipt.status, "accepted");
        return atPlayerBoundary(player, before.cursor);
      });
      assert.equal(calls, 2, "generic feedback cannot substitute for a player-visible outcome at exhaustion");
      assert.equal(after.floor, "human");
      assert.equal(after.pauseReason, undefined);
      assert.equal(after.transcript.filter(({ text }) => text === scene).length, 1);
      assert.deepEqual(await store.pending(), []);
    }, { activationBudget: 1 });
  }), timeout);

linuxTest("TURN-RESOLUTION: resuming a concurrent manual pause recovers a committed world-only ruling", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const world = "The drawer is open and holds a folded map.";
    const scene = "Inside the drawer, you see a folded map.";
    const settings = { activationBudget: 1 };
    const context = z.object({
      world: z.string(),
      request: z.object({ id: z.string() }).optional(),
      completedRequest: z.object({ id: z.string() }).optional(),
    });
    const id = await play(root, cast.provider, async ({ table, player, store }) => {
      const id = await request(table, "open-drawer-before-pause", { kind: "perform_action", text: "I open the drawer." });
      await cast.turn(table, "gm", async (tool, input) => {
        assert.equal(tool, "gm_turn");
        assert.equal(context.parse(turnContext(input)).request?.id, id);
        // Pause while the ordinary activation is awaiting its provider response.
        assert.equal((await playerCommand(player, "pause-before-ruling", { kind: "pause" })).status, "accepted");
        assert.equal((await player.snapshot()).pauseReason, "Paused by the human");
        assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
        assert.notEqual(table.inspect().world, world);
        return completion(tool, [{ name: "adjudicate", request: id, world }]);
      });
      const paused = await player.snapshot();
      assert.equal(paused.floor, "paused");
      assert.equal(paused.pauseReason, "Paused by the human");
      assert.equal(table.inspect().world, world);
      assert.deepEqual(await store.pending(), [], "the committed ruling already consumed the request");
      assert.equal(await table.step(), null, "recovery cannot override a manual pause");
      return id;
    }, settings);
    await play(root, cast.provider, async ({ table, player, store }) => {
      const before = await player.snapshot();
      assert.equal(before.floor, "paused");
      assert.equal(before.pauseReason, "Paused by the human");
      assert.equal(table.inspect().world, world);
      assert.deepEqual(await store.pending(), []);
      let calls = 0;
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn");
        assert.equal(++calls, 1);
        resolutionGuidance(input);
        const turn = context.parse(turnContext(input));
        assert.equal(turn.world, world);
        assert.equal(turn.request, undefined, "Resume must not enqueue or replay the committed ruling");
        assert.equal(turn.completedRequest?.id, id);
        return completion(tool, [{ name: "observe", to: "kael", text: scene }, { name: "handoff" }]);
      }, async () => {
        assert.equal((await playerCommand(player, "resume-missing-outcome", { kind: "resume" })).status, "accepted");
        return atPlayerBoundary(player, before.cursor);
      });
      assert.equal(calls, 1);
      assert.equal(after.floor, "human");
      assert.equal(after.transcript.filter(({ text }) => text === scene).length, 1);
      assert.deepEqual(await store.pending(), []);
    }, settings);
  }), timeout);

linuxTest("TURN-RESOLUTION: a valid but unfinished final activation keeps the request and its checkpoint", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const world = "The cabinet has a silver catch beneath the handle.";
    const action = "I try to open the cabinet.";
    const scene = "You press the catch and the door swings open.";
    const read = { name: "read_world" } as const;
    const settings = { activationBudget: 1, world };
    const context = z.object({ request: z.object({ id: z.string() }), results: z.array(z.unknown()) });
    const readResult = [{ call: read, result: { ok: true, text: world } }];
    const id = await play(root, cast.provider, async ({ table, player, store }) => {
      const id = await request(table, "try-cabinet", { kind: "perform_action", text: action });
      let calls = 0;
      await cast.turn(table, "gm", (tool, input) => {
        assert.equal(tool, "gm_turn");
        const turn = context.parse(turnContext(input));
        assert.equal(turn.request.id, id);
        if (++calls === 1) return completion(tool, [read]);
        assert.equal(calls, 2);
        assert.deepEqual(turn.results, readResult);
        return completion(tool, [{ name: "update_world", text: "Private note: inventory the cabinet later." }]);
      });
      assert.equal(calls, 2);
      const boundary = await player.snapshot();
      assert.equal(boundary.floor, "table", "valid but incomplete adjudication at the last activation must schedule recovery");
      assert.equal(boundary.pauseReason, undefined);
      assert.deepEqual(boundary.transcript.map(({ text }) => text), [action]);
      assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
      return id;
    }, settings);
    await play(root, cast.provider, async ({ player, start, store }) => {
      const before = await player.snapshot();
      assert.equal((await playerCommand(player, "try-something-else", { kind: "wait" })).status, "conflict");
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn");
        resolutionGuidance(input);
        const turn = context.parse(turnContext(input));
        assert.equal(turn.request.id, id);
        assert.deepEqual(turn.results, readResult, "reopening must preserve the authorized read without needing a new call");
        return completion(tool, [{ name: "adjudicate", request: id, observations: [{ to: "kael", text: scene }] }]);
      }, async () => {
        start();
        return atPlayerBoundary(player, before.cursor);
      });
      assert.equal(after.floor, "human");
      assert.deepEqual(after.transcript.map(({ text }) => text), [action, scene]);
      assert.deepEqual(await store.pending(), []);
    }, settings);
  }), timeout);

linuxTest("TURN-RESOLUTION: manual pause preserves an unfinished final activation and its authorized read", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const world = "The cabinet's spring latch is under its left hinge.";
    const action = "I open the cabinet.";
    const scene = "You release the latch and open the cabinet.";
    const settings = { activationBudget: 1, world };
    const read = { name: "read_world" } as const;
    const readResult = [{ call: read, result: { ok: true, text: world } }];
    const context = z.object({ request: z.object({ id: z.string() }), results: z.array(z.unknown()) });
    const id = await play(root, cast.provider, async ({ table, player, store }) => {
      const id = await request(table, "open-cabinet-before-pause", { kind: "perform_action", text: action });
      let calls = 0;
      await cast.turn(table, "gm", async (tool, input) => {
        assert.equal(tool, "gm_turn");
        const turn = context.parse(turnContext(input));
        assert.equal(turn.request.id, id);
        if (++calls === 1) return completion(tool, [read]);
        assert.equal(calls, 2);
        assert.deepEqual(turn.results, readResult);
        // Pause after the authorized read but before the final batch arrives.
        assert.equal((await playerCommand(player, "pause-after-read", { kind: "pause" })).status, "accepted");
        return completion(tool, [{ name: "update_world", text: "Private note: inspect the latch later." }]);
      });
      assert.equal(calls, 2);
      const paused = await player.snapshot();
      assert.equal(paused.floor, "paused");
      assert.equal(paused.pauseReason, "Paused by the human");
      assert.deepEqual(paused.transcript.map(({ text }) => text), [action]);
      assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
      assert.equal(await table.step(), null);
      return id;
    }, settings);

    const activationCalls: number[] = [];
    await play(root, cast.provider, async ({ player, store }) => {
      const paused = await player.snapshot();
      assert.equal(paused.floor, "paused");
      assert.equal(paused.pauseReason, "Paused by the human");
      assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
      let calls = 0;
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn");
        assert.equal(++calls, 1);
        resolutionGuidance(input);
        const turn = context.parse(turnContext(input));
        assert.equal(turn.request.id, id);
        assert.deepEqual(turn.results, readResult, "the first recovery inference must already have the authorized read");
        return completion(tool, [{ name: "adjudicate", request: id, observations: [{ to: "kael", text: scene }] }]);
      }, async () => {
        assert.equal((await playerCommand(player, "resume-unfinished-action", { kind: "resume" })).status, "accepted");
        return atPlayerBoundary(player, paused.cursor);
      });
      assert.equal(calls, 1);
      assert.deepEqual(activationCalls, [1], "only adjudication is a fresh tool call");
      assert.equal(after.floor, "human");
      assert.deepEqual(after.transcript.map(({ text }) => text), [action, scene]);
      assert.deepEqual(await store.pending(), []);
    }, { ...settings, onActivation: ({ calls }) => activationCalls.push(calls) });
  }), timeout);

linuxTest("TURN-RESOLUTION: three timeouts survive reopen and require manual Resume without redrawing", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const budgetMs = 20_001;
    const world = "A map lies just inside the cabinet.";
    const read = { name: "read_world" } as const;
    const timedOutAttempts: number[] = [];
    let draws = 0;
    const settings: FixtureOptions = {
      ...await diceSystem(root, () => { draws++; return 0.5; }),
      world, elapsedBudgetMs: budgetMs, resolutionBudgetMs: budgetMs,
      onActivation: ({ resolution }) => {
        if (resolution?.outcome === "timed_out") timedOutAttempts.push(resolution.attempt);
      },
    };
    function timeoutGmTurn(table: GameTable, script: (tool: string, input: string, expire: () => void) => Response) {
      return withActivationDeadline(budgetMs, (expire) =>
        cast.turn(table, "gm", (tool, input) => script(tool, input, expire)));
    }
    const source = z.object({
      request: z.object({ id: z.string() }),
      results: z.array(z.object({ call: z.object({ name: z.string() }), result: z.unknown() })),
    });
    type Roll = ReturnType<GameTable["inspect"]>["rolls"][number];
    function assertCarriedResults(input: string, acceptance: string, roll: Roll) {
      const { request, results } = source.parse(turnContext(input));
      assert.equal(request.id, acceptance);
      assert.deepEqual(results.find(({ call }) => call.name === "read_world")?.result, { ok: true, text: world });
      assert.deepEqual(results.find(({ call }) => call.name === "roll_check")?.result, { ok: true, roll });
      assert.ok(!input.includes("Unfinished proposal"));
      return request.id;
    }
    const scene = "The cabinet opens and you see the map.";
    let attempts = 0;
    function nextAttempt(check: string, acceptance: string, roll: Roll) {
      return (tool: string, input: string, expire: () => void) => {
        assert.equal(tool, "gm_turn");
        resolutionGuidance(input, budgetMs);
        assertCarriedResults(input, acceptance, roll);
        attempts++;
        return unfinished(completion("gm_turn", [{ name: "roll_check", id: check }]), () => {}, expire);
      };
    }

    const saved = await play(root, cast.provider, async (game) => {
      const { table, player, store } = game;
      const { check, acceptance } = await acceptedCheck(game, cast);
      const { transcript } = await player.snapshot();
      assert.deepEqual(transcript.map(({ kind }) => kind), ["perform_action", "check_offer"],
        "the check offer belongs to the preceding player action; check acceptance is not a transcript entry");
      let calls = 0;
      await timeoutGmTurn(table, (tool, input, expire) => {
        assert.equal(tool, "gm_turn");
        assert.equal(source.parse(turnContext(input)).request.id, acceptance);
        if (++calls === 1) return completion(tool, [read, { name: "roll_check", id: check }]);
        assert.equal(calls, 2);
        return unfinished(completion(tool, [{
          name: "adjudicate", request: acceptance, observations: [{ to: "kael", text: "Unfinished proposal" }],
        }]), () => {}, expire);
      });
      const [roll] = table.inspect().rolls;
      assert.ok(roll);
      const journal = await store.operations(acceptance);
      assert.equal(journal.length, 1);
      assert.equal(draws, 2);
      assert.equal((await player.snapshot()).floor, "table");
      await timeoutGmTurn(table, nextAttempt(check, acceptance, roll));
      assert.equal(attempts, 1);
      assert.deepEqual(timedOutAttempts, [1]);
      assert.deepEqual((await player.snapshot()).transcript, transcript);
      assert.equal((await player.snapshot()).floor, "table", "one failed attempt must not require Resume");
      assert.equal((await playerCommand(player, "skip-original-action", { kind: "wait" })).status, "conflict");
      return { check, acceptance, roll, transcript, journal };
    }, settings);

    const paused = await play(root, cast.provider, async ({ table, player, store }) => {
      assert.equal((await player.snapshot()).floor, "table");
      assert.deepEqual(await store.operations(saved.acceptance), saved.journal);
      const attempt = nextAttempt(saved.check, saved.acceptance, saved.roll);
      await timeoutGmTurn(table, attempt);
      assert.equal(attempts, 2);
      assert.equal((await player.snapshot()).floor, "table");
      await timeoutGmTurn(table, attempt);
      assert.equal(attempts, 3);
      assert.deepEqual(timedOutAttempts, [1, 2, 3]);
      const paused = await player.snapshot();
      assert.equal(paused.floor, "paused");
      assert.match(paused.pauseReason ?? "", /\b(?:finish|resolve|complete|resolution)\b/i);
      assert.match(paused.pauseReason ?? "", /\b(?:resume|retry)\b/i);
      assert.notEqual(paused.pauseReason, "Paused by the human");
      assert.notEqual(paused.pauseReason, temporaryProviderPause);
      assert.deepEqual(paused.transcript, saved.transcript);
      assert.deepEqual((await store.pending()).map(({ id }) => id), [saved.acceptance]);
      assert.equal(draws, 2);
      return paused;
    }, settings);

    await play(root, cast.provider, async ({ table, player, store }) => {
      assert.deepEqual(await player.snapshot(), paused);
      assert.equal(await table.step(), null, "reopening cannot grant a fourth automatic attempt");
      assert.equal((await playerCommand(player, "new-action", { kind: "wait" })).status, "conflict");
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn");
        const request = assertCarriedResults(input, saved.acceptance, saved.roll);
        return completion(tool, [{ name: "adjudicate", request, observations: [{ to: "kael", text: scene }] }]);
      }, async () => {
        assert.equal((await playerCommand(player, "manual-resume", { kind: "resume" })).status, "accepted");
        return atPlayerBoundary(player, paused.cursor);
      });
      assert.equal(after.floor, "human");
      assert.deepEqual(after.transcript.map(({ text }) => text), [...saved.transcript.map(({ text }) => text), scene]);
      assert.deepEqual(await store.pending(), []);
      assert.equal(draws, 2);
    }, settings);
  }), timeout);

linuxTest("TURN-RESOLUTION: activation exhaustion after a visible scene hands back control and keeps Continue", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const action = "I ask for the map.";
    const scene = "The archivist sets a map on the lectern.";
    const observe = z.object({ request: z.object({ id: z.string() }) });
    await play(root, cast.provider, async ({ table, player, store }) => {
      const before = await player.snapshot();
      let gmCalls = 0;
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn", "the exhausted exchange must not run the optional character");
        assert.equal(++gmCalls, 1, "a published scene needs a handoff, not a resolution attempt");
        const { request } = observe.parse(turnContext(input));
        return completion(tool, [
          { name: "adjudicate", request: request.id, observations: [{ to: "kael", text: scene }] },
          { name: "invite", character: "caldris" },
        ]);
      }, async () => {
        assert.equal((await playerCommand(player, "ask-for-map", { kind: "perform_action", text: action })).status, "accepted");
        return atPlayerBoundary(player, before.cursor);
      });
      assert.equal(after.floor, "human");
      assert.equal(after.pauseReason, undefined);
      assert.deepEqual(after.transcript.map(({ text }) => text), [action, scene]);
      assert.deepEqual(await store.pending(), []);

      let characterCalls = 0;
      const continued = await cast.drive((tool) => {
        assert.equal(tool, "character_turn");
        assert.equal(++characterCalls, 1);
        return completion(tool, [{ name: "intent", intent: { kind: "wait" } }]);
      }, async () => {
        assert.equal((await playerCommand(player, "continue-after-handoff", { kind: "continue" })).status, "accepted");
        return atPlayerBoundary(player, after.cursor);
      });
      assert.equal(continued.floor, "human");
      assert.deepEqual(continued.transcript, after.transcript);
      assert.equal(characterCalls, 1);
      assert.equal(await table.step(), null);
    }, { activationBudget: 1 });
  }), timeout);

linuxTest("TURN-RESOLUTION: an unpublished narration source is not a player-visible scene", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const source = "The hidden hinge gives way to a stairwell.";
    const action = "I press the hinge.";
    await play(root, cast.provider, async ({ table, player, start }) => {
      const id = await request(table, "press-hinge", { kind: "perform_action", text: action });
      await cast.batch(table, "gm_turn", [
        { name: "advance_scene" },
        { name: "adjudicate", request: id, observations: [{ to: "kael", text: source }] },
        { name: "invite", character: "caldris" },
      ]);
      const boundary = await player.snapshot();
      assert.deepEqual(boundary.transcript.map(({ text }) => text), [action], "a prepared account is not yet published");
      assert.equal(boundary.floor, "table", "an unpublished source must not trigger an early handoff");

      const scene = "The stairwell opens in front of you.";
      let calls = 0;
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn", "budget recovery must not schedule the Narrator or an optional character");
        assert.equal(++calls, 1);
        resolutionGuidance(input);
        return completion(tool, [{ name: "observe", to: "kael", text: scene }, { name: "handoff" }]);
      }, async () => {
        start();
        return atPlayerBoundary(player, boundary.cursor);
      });
      assert.equal(after.floor, "human");
      assert.equal(calls, 1);
      assert.ok(after.transcript.some(({ text }) => text === scene));
      assert.equal(await table.step(), null);
    }, {
      activationBudget: 1,
      participants: [
        { id: "gm", name: "GM", role: "gm", controller: "agent" },
        { id: "kael", name: "Kael", role: "character", controller: "human" },
        { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
        { id: "narrator", name: "Narrator", role: "narrator", controller: "agent" },
      ],
    });
  }), timeout);

linuxTest("TURN-RESOLUTION: successful but silent GM activations are bounded and never run optional characters", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const settings = { activationBudget: 1 };
    const action = "I inspect the shelf.";
    await play(root, cast.provider, async ({ table, store }) => {
      await request(table, "inspect-shelf", { kind: "perform_action", text: action });
      const before = await loadGame(store, adventureID, "freeform", "kael");
      assert.ok(before);
      // Install a boundary with the action consumed, a privately advanced
      // scene and an optional invitation. No player-facing delivery landed.
      // Start before recovery, not by manufacturing an attempt counter.
      const next = structuredClone(before);
      next.state.pending = [];
      next.state.budget.activations = 1;
      next.state.sceneRevision++;
      next.state.invitations = [{ character: "caldris", sceneRevision: next.state.sceneRevision }];
      await publish(store, next, before);
    }, settings);

    const activations: { actor: string; outcome: string }[] = [];
    await play(root, cast.provider, async ({ player, start, table }) => {
      const before = await player.snapshot();
      assert.equal(before.floor, "table");
      assert.equal(before.sceneRevision, 1);
      let attempts = 0;
      const after = await cast.drive((tool, input) => {
        assert.equal(tool, "gm_turn");
        resolutionGuidance(input);
        assert.ok(++attempts <= 3, "no fourth automatic GM attempt");
        return completion(tool, [{ name: "update_world", text: `Private note ${attempts}.` }]);
      }, async () => {
        start();
        return atPlayerBoundary(player, before.cursor);
      });
      assert.equal(attempts, 3);
      assert.deepEqual(activations, Array.from({ length: 3 }, () => ({ actor: "gm", outcome: "committed" })));
      assert.deepEqual(after.transcript.map(({ text }) => text), [action]);
      assert.equal(after.floor, "paused");
      assert.match(after.pauseReason ?? "", /\b(?:resume|retry)\b/i);
      assert.equal(await table.step(), null);
    }, { ...settings, onActivation: ({ actor, outcome }) => activations.push({ actor, outcome }) });
  }), timeout);

linuxTest("TURN-RESOLUTION: manual pause and provider failure are not budget recovery", () =>
  adventure(async (root) => {
    const cast = scriptedProvider();
    const settings = { activationBudget: 1, elapsedBudgetMs: 2_500 };
    const action = "I search the shelves.";
    const id = await play(root, cast.provider, async ({ table, player }) => {
      const id = await request(table, "search-shelves", { kind: "perform_action", text: action });
      await table.pause();
      assert.equal((await player.snapshot()).pauseReason, "Paused by the human");
      assert.equal(await table.step(), null);
      return id;
    }, settings);
    await play(root, cast.provider, async ({ table, player, store }) => {
      assert.equal((await player.snapshot()).pauseReason, "Paused by the human");
      assert.equal(await table.step(), null);
      await table.resume();
      await cast.turn(table, "gm", (tool) => {
        assert.equal(tool, "gm_turn");
        return new Response(null, { status: 503 });
      });
      assert.equal((await player.snapshot()).pauseReason, temporaryProviderPause,
        "a provider failure on the last ordinary activation must not start budget recovery");
      assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
      assert.equal(await table.step(), null);

      await table.resume();
      await cast.turn(table, "gm", (tool) => {
        assert.equal(tool, "gm_turn");
        return unfinished(completion(tool, [{
          name: "adjudicate", request: id, observations: [{ to: "kael", text: "A draft result." }],
        }]), () => {});
      });
      assert.equal((await player.snapshot()).floor, "table", "only the time limit should schedule recovery");

      await cast.turn(table, "gm", (tool, input) => {
        assert.equal(tool, "gm_turn");
        resolutionGuidance(input);
        return new Response(null, { status: 503 });
      });
      const failure = await player.snapshot();
      assert.equal(failure.floor, "paused");
      assert.equal(failure.pauseReason, temporaryProviderPause);
      assert.deepEqual(failure.transcript.map(({ text }) => text), [action]);
      assert.deepEqual((await store.pending()).map(({ id }) => id), [id]);
      assert.equal(await table.step(), null);
    }, settings);
  }), timeout);

linuxTest("BTR-01: a durable damage roll remains playable after a replacement search and provider failure", () =>
  adventure(async (root) => {
    const outputTokens = 512;
    // Keep the original narrow query/dice budget and leave room for the
    // exchange countdown and handoff guidance now present in every request.
    const contextTokens = 4_400;
    const cast = scriptedProvider({ contextTokens, outputTokens });
    let draws = 0;
    const limits = { random: () => { draws++; return 0.9999; } };
    const longSearch = { name: "search_world", query: "查".repeat(200) } as const;
    const shortSearch = { name: "search_world", query: "hinge" } as const;
    const damage = {
      name: "roll_dice", id: "damage", groups: [
        { count: 4, sides: 1000, label: "Impact", modifier: 3 },
        { count: 4, sides: 1000, label: "Sparks", modifier: -2 },
        { count: 4, sides: 1000, label: "Debris", modifier: 0 },
      ],
    } satisfies Tool;
    const action = "I strike the cabinet.";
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

    const id = await play(root, cast.provider, async ({ table, store }) => {
      const id = await request(table, "strike-cabinet", { kind: "perform_action", text: action });
      await seedLegacyPause(store, "Exchange tool call budget reached", {
        owner: "gm", requestId: id, reads: [longSearch],
      });
      return id;
    }, limits);

    const interrupted = await play(root, cast.provider, async ({ table, store, player }) => {
      assert.equal(table.humanView().floor, "paused");
      assert.equal(await table.step(), null, "an old pause still waits for the player to resume");
      assert.deepEqual((await store.pending()).map((work) => work.id), [id]);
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
      assert.deepEqual((await player.snapshot()).transcript.map(({ text }) => text), [action]);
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
        assert.deepEqual(snapshot.transcript.map(({ text }) => text), [action, observation]);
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
const readInscription = "Read me the whole inscription.";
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
  exchangeGuidance(input, 12);
  assert.ok(!input.includes("\uFFFD"), "fragment boundaries must not corrupt UTF-8");
  assert.ok(!input.includes(caldrisSecret), "GM reflection must not see Caldris's journal");
}

async function seedInscription({ table }: Game, cast: Cast) {
  const id = await request(table, "read-inscription", { kind: "say", text: readInscription });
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
        const before = await player.snapshot();
        const notes = await store.readMarkdown(gmNotes, { role: "gm" });
        assert.deepEqual(before.transcript.map(({ text }) => text), [readInscription, privateInscription, laterObservation]);
        const id = await request(table, key, intent);
        const { transcript } = await player.snapshot();
        assert.deepEqual(transcript.map(({ text }) => text), [readInscription, privateInscription, laterObservation, intent.text]);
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
        assert.deepEqual(snapshot.transcript.map(({ text }) => text), [readInscription, privateInscription, laterObservation, intent.text, outcome],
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
    assert.deepEqual((await player.snapshot()).transcript.map(({ text }) => text), [...waitTranscript, current, observation]);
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
// These cases stress the cast context per request, not the elapsed limit.
const memoryExchange = { elapsedBudgetMs: 2 * timeout };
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

linuxTest("MEM-02: a legacy token pause resumes mixed sheet and journal reads without starting over", () =>
  adventure(async (root) => {
    const cast = scriptedProvider(memoryLimits);
    const sheet = "Caldris is the annex watchkeeper.";
    const fact = "The annex key is inside the empty tripwire spool.";
    const journal = `Annex patrol ledger.\n${"Rechecked. ".repeat(600)}\n${fact}`;
    const proof = `I finished reading the annex ledger: ${fact}`;
    await play(root, cast.provider, async () => {});
    const directory = join(root, "characters", "caldris");
    await Promise.all([
      writeFile(join(directory, "journal.md"), journal),
      writeFile(join(directory, "character.md"), sheet),
    ]);

    const { id, offset } = await play(root, cast.provider, async ({ table, store }) => {
      await invite(table, cast, "locate-annex-ledger");
      let id: string | undefined;
      let offset: number | undefined;
      await cast.turn(table, "caldris", (tool, input, wireBytes) => {
        if (tool === "save_continuity") return completion(tool, "I keep an annex patrol ledger.");
        assert.equal(tool, "character_turn");
        const [result] = memoryResults(input, wireBytes);
        if (!result) return completion(tool, [{ name: "search_memory", query: "Annex patrol ledger" }]);
        if (result.call.name === "search_memory") {
          id = result.result.matches?.[0]?.id;
          assert.ok(id);
          return completion(tool, [{ name: "read_memory", id }]);
        }
        offset = result.result.nextOffset;
        return completion(tool, [{ name: "intent", intent: { kind: "wait" } }]);
      });
      assert.ok(id && offset, "the legacy save represents a read that advanced past the first page");
      assert.equal(table.humanView().floor, "human");
      await invite(table, cast, "resume-annex-ledger");
      await seedLegacyPause(store, "Exchange token budget reached", {
        owner: "caldris",
        reads: [{ name: "read_character", character: "caldris" }, { name: "read_memory", id, offset }],
      });
      return { id, offset };
    }, memoryExchange);

    await play(root, cast.provider, async ({ table, store }) => {
      assert.equal(table.humanView().floor, "paused");
      assert.equal(await store.readMarkdown(memoryJournal, memoryOwner), journal);
      await table.resume();
      let frontier = offset;
      await cast.turn(table, "caldris", (tool, input, wireBytes) => {
        if (tool === "save_continuity") return completion(tool, "I keep an annex patrol ledger.");
        assert.equal(tool, "character_turn");
        const results = memoryResults(input, wireBytes);
        const character = results.find(({ call }) => call.name === "read_character");
        const page = results.find(({ call }) => call.name === "read_memory");
        assert.equal(character?.result.text, sheet);
        assert.ok(page);
        assert.equal(page.call.offset, frontier, "resume must replay the latest page, then advance without gaps");
        const { text, nextOffset } = page.result;
        assert.ok(text);
        assert.equal(text, journal.slice(frontier, frontier + text.length));
        frontier += text.length;
        if (nextOffset !== undefined) {
          assert.equal(nextOffset, frontier);
          return completion(tool, [{ name: "read_memory", id, offset: frontier }]);
        }
        assert.equal(frontier, journal.length);
        return completion(tool, [{ name: "remember", text: proof }]);
      });
      assert.equal(frontier, journal.length);
      assert.equal(table.humanView().floor, "human");
      assert.equal(await store.readMarkdown(memoryJournal, memoryOwner), `${journal}\n\n${proof}`);
    }, memoryExchange);
    await play(root, cast.provider, async ({ table, store }) => {
      assert.equal(await table.step(), null);
      assert.equal(await store.readMarkdown(memoryJournal, memoryOwner), `${journal}\n\n${proof}`);
    }, memoryExchange);
  }), timeout);
