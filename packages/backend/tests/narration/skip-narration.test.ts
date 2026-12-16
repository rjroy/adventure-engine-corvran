import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { PlayerCommandSchema, type PlayerEvent, type PlayerSnapshot } from "@corvran/shared";
import { z } from "zod";
import type { PlayerGame } from "../../src/player-api";
import { gmTurn, replayedText, withFixture } from "./fixture";

const world = "GM only: the archivist hid the ledger in a false drawer.";
const other = "Caldris alone hears the cabinet hinge.";
const observations = ["The latch releases.", "The eastern door opens onto the gallery."] as const;
const requestContext = z.object({ request: z.object({ id: z.string(), intent: z.object({ text: z.string().optional() }) }) });
const narrationTarget = z.object({ narrationId: z.string().min(1) });

function requestIn(context: string) {
  return requestContext.parse(JSON.parse(context)).request;
}

function command(snapshot: PlayerSnapshot, key: string, intent: unknown) {
  return PlayerCommandSchema.parse({ key, expectedRevision: snapshot.sceneRevision, intent });
}

function narrationId(state: unknown) {
  const parsed = narrationTarget.safeParse(state);
  return parsed.success ? parsed.data.narrationId : undefined;
}

function skipCommand(snapshot: PlayerSnapshot, key: string) {
  const id = narrationId(snapshot);
  // Send a valid command against the current wire contract, even before it
  // exposes an ID. The stale-command regression must fail on behavior.
  return command(snapshot, key, id === undefined ? { kind: "skip_narration" } : { kind: "skip_narration", narrationId: id });
}

async function submitToFloor(player: PlayerGame, key: string, intent: unknown, floor: PlayerSnapshot["floor"]) {
  const before = await player.snapshot();
  const receipt = await player.submit(command(before, key, intent));
  assert.equal(receipt.status, "accepted");
  for await (const event of player.events(before.cursor, AbortSignal.timeout(45_000))) {
    if (event.kind === "state" && event.state.floor === floor) return player.snapshot();
  }
  assert.fail(`the accepted ${key} command did not reach ${floor}`);
}

async function replayThrough(player: PlayerGame, cursor: number) {
  const events: PlayerEvent[] = [];
  for await (const event of player.events(0, AbortSignal.timeout(5_000))) {
    events.push(event);
    if (event.cursor === cursor) return events;
  }
  assert.fail("player replay did not reach the snapshot cursor");
}

test.skipIf(process.platform !== "linux")("NAR-01: skip breaks the persisted narration context dead end", async () => {
  await withFixture({ narrator: true, world, dice: true, contextTokens: 8_192 }, async (fixture) => {
    const { script } = fixture;
    const action = "I try the east door.";
    const stakes = "The old door could jam.";
    const changedWorld = `${world}\nThe eastern door is open.`;
    const privateExchanges = Array.from({ length: 4 }, (_, index) => ({
      question: `Private clarification ${index + 1}: is the panel style safe to describe?`,
      answer: `Private answer ${index + 1}: the panels have no clues.${" panel".repeat(260)}`,
    }));
    const game = await fixture.open();
    const committed = await (async () => {
      try {
        const ordinaryPause = await submitToFloor(game.player, "ordinary-pause", { kind: "pause" }, "paused");
        expect(ordinaryPause).not.toHaveProperty("canSkipNarration", true);
        await submitToFloor(game.player, "leave-ordinary-pause", { kind: "resume" }, "human");

        script.stage(({ context }) => gmTurn(
          { name: "offer_check", request: requestIn(context).id, difficulty: 2, stakes },
          { name: "handoff" },
        ));
        const offer = await submitToFloor(game.player, "try-door", { kind: "perform_action", text: action }, "human");
        const check = offer.activeCheck;
        assert.ok(check);
        script.assertHealthy();
        script.assertDone();

        script.stage(
          () => gmTurn({ name: "roll_check", id: check.id }),
          ({ context }) => gmTurn({
            name: "adjudicate", request: requestIn(context).id, world: changedWorld,
            observations: [...observations.map((text) => ({ to: "kael", text })), { to: "caldris", text: other }],
          }, { name: "handoff" }),
          ...privateExchanges.flatMap(({ question, answer }) => [
            async ({ context, wire }: { context: string; wire: string }) => {
              assert.ok(observations.every((text) => context.includes(text)));
              assert.ok(!wire.includes(world) && !wire.includes(other));
              expect(await game.player.snapshot()).not.toHaveProperty("canSkipNarration", true);
              return { name: "ask_gm", input: { question } };
            },
            ({ context }: { context: string }) => {
              const pending = requestIn(context);
              assert.equal(pending.intent.text, question);
              return gmTurn({ name: "answer", request: pending.id, text: answer });
            },
          ]),
        );
        const paused = await submitToFloor(game.player, "accept-roll", { kind: "check_response", id: check.id, choice: "accept" }, "paused");
        script.assertHealthy();
        script.assertDone();
        const { narration, rolls } = game.table.inspect();
        assert.equal(narration?.clarifications.length, privateExchanges.length, "all four answers must commit before the context pause");
        assert.ok(narration);
        assert.deepEqual(narration.observations.map(({ text }) => text), [...observations]);
        assert.deepEqual(paused.transcript.map(({ text }) => text), [action, stakes]);
        assert.equal(fixture.draws(), 1);
        return { ids: narration.observations.map(({ id }) => id), rolls, cursor: paused.cursor };
      } finally {
        await game.close();
      }
    })();

    const restarted = await fixture.open();
    try {
      assert.equal((await restarted.player.snapshot()).cursor, committed.cursor);
      const repaused = await submitToFloor(restarted.player, "retry-narration", { kind: "resume" }, "paused");
      script.assertHealthy();
      script.assertDone();
      expect(repaused).toHaveProperty("canSkipNarration", true);
      assert.deepEqual(repaused.transcript.map(({ text }) => text), [action, stakes]);
      assert.equal(restarted.table.inspect().narration?.clarifications.length, 4);
    } finally {
      await restarted.close();
    }

    const recovered = await fixture.open();
    try {
      const paused = await recovered.player.snapshot();
      expect(paused).toHaveProperty("canSkipNarration", true);
      const skip = skipCommand(paused, "use-original-observations");
      const receipt = await recovered.player.submit(skip);
      assert.equal(receipt.status, "accepted");
      const skipped = await recovered.player.snapshot();
      expect(skipped).not.toHaveProperty("canSkipNarration", true);
      assert.equal(skipped.floor, "human");
      assert.equal(skipped.pending, false);
      assert.deepEqual(skipped.transcript.map(({ text }) => text), [action, stakes, ...observations]);
      assert.deepEqual(skipped.transcript.slice(2).map(({ id }) => id), committed.ids);
      assert.deepEqual(await replayedText(recovered), [action, stakes, ...observations]);
      assert.equal(recovered.table.inspect().narration, undefined);
      assert.deepEqual(await recovered.store.pending(), []);
      assert.equal(await recovered.store.readMarkdown({ kind: "world" }, { role: "gm" }), changedWorld);
      assert.equal(fixture.draws(), 1);
      assert.deepEqual(recovered.table.inspect().rolls, committed.rolls);
      script.assertHealthy();
      script.assertDone();

      assert.deepEqual(await recovered.player.submit(skip), receipt, "retrying the same command must replay its receipt");
      assert.equal((await recovered.player.submit(command(skipped, "skip-again", skip.intent))).status, "conflict");
      assert.equal((await recovered.player.snapshot()).cursor, skipped.cursor);

      const answer = "Yes, the gallery is open.";
      const question = "Can I enter the gallery?";
      script.stage(({ context }) => {
        const next = requestIn(context);
        assert.equal(next.intent.text, question);
        return gmTurn({ name: "answer", request: next.id, text: answer });
      });
      const playing = await submitToFloor(recovered.player, "ask-after-skip", { kind: "ask_gm", text: question }, "human");
      script.assertHealthy();
      script.assertDone();
      assert.equal(fixture.draws(), 1);
      assert.deepEqual(playing.transcript.map(({ text }) => text), [action, stakes, ...observations, question, answer]);
      const replay = await replayThrough(recovered.player, playing.cursor);
      const publicData = JSON.stringify({ playing, replay });
      for (const secret of [world, other, ...privateExchanges.flatMap(({ question, answer: reply }) => [question, reply.slice(0, 45)])]) {
        assert.ok(!publicData.includes(secret), "a private record leaked to the player");
      }
    } finally {
      await recovered.close();
    }
  });
}, 120_000);

test.skipIf(process.platform !== "linux")("NAR-01: skipping also clears a queued private clarification", async () => {
  await withFixture({ narrator: true, world }, async (fixture) => {
    const { script } = fixture;
    const question = "Private question: is the hinge a clue?";
    const action = "I lift the latch.";
    const game = await fixture.open();
    try {
      script.stage(
        ({ context }) => gmTurn({ name: "adjudicate", request: requestIn(context).id,
          observations: [{ to: "kael", text: observations[0] }],
        }),
        () => ({ name: "ask_gm", input: { question } }),
        ({ context }) => {
          assert.equal(requestIn(context).intent.text, question);
          return new Response("private failure details", { status: 503 });
        },
      );
      const paused = await submitToFloor(game.player, "examine", { kind: "perform_action", text: action }, "paused");
      script.assertHealthy();
      script.assertDone();
      assert.deepEqual(paused.transcript.map(({ text }) => text), [action]);
      assert.ok(game.table.inspect().pending.some(({ from, intent }) =>
        from === "narrator" && intent.kind === "ask_gm" && intent.text === question));
    } finally {
      await game.close();
    }

    const recovered = await fixture.open();
    try {
      const before = await recovered.player.snapshot();
      expect(before).toHaveProperty("canSkipNarration", true);
      const receipt = await recovered.player.submit(skipCommand(before, "skip-pending-clarification"));
      assert.equal(receipt.status, "accepted");
      const after = await recovered.player.snapshot();
      assert.equal(after.floor, "human");
      expect(after).not.toHaveProperty("canSkipNarration", true);
      assert.deepEqual(recovered.table.inspect().pending, []);
      assert.deepEqual(await recovered.store.pending(), []);
      assert.deepEqual(await replayedText(recovered), [action, observations[0]]);
      const replay = await replayThrough(recovered.player, after.cursor);
      assert.ok(!JSON.stringify({ after, replay }).includes(question));
      script.assertHealthy();
      script.assertDone();
    } finally {
      await recovered.close();
    }
  });
}, 90_000);

test.skipIf(process.platform !== "linux")("NAR-01: a stale skip cannot publish another paused account in the same scene", async () => {
  await withFixture({ narrator: true, world }, async (fixture) => {
    const { script } = fixture;
    async function pauseAccount(key: string, action: string, text: string) {
      const game = await fixture.open();
      try {
        script.stage(
          ({ context }) => gmTurn({
            name: "adjudicate", request: requestIn(context).id, observations: [{ to: "kael", text }],
          }),
          ({ context }) => {
            assert.ok(context.includes(text));
            return new Response(null, { status: 503 });
          },
        );
        const paused = await submitToFloor(game.player, key, { kind: "perform_action", text: action }, "paused");
        script.assertHealthy();
        script.assertDone();
        expect(paused).toHaveProperty("canSkipNarration", true);
        return paused;
      } finally {
        await game.close();
      }
    }

    const firstAction = "I try the latch.";
    const secondAction = "I try the door.";
    const first = await pauseAccount("the-latch", firstAction, observations[0]);
    const oldSkip = skipCommand(first, "skip-first-account");
    const firstGame = await fixture.open();
    const oldReceipt = await (async () => {
      try {
        const receipt = await firstGame.player.submit(oldSkip);
        assert.equal(receipt.status, "accepted");
        assert.deepEqual(await replayedText(firstGame), [firstAction, observations[0]]);
        return receipt;
      } finally {
        await firstGame.close();
      }
    })();

    const second = await pauseAccount("the-door", secondAction, observations[1]);
    assert.equal(second.sceneRevision, first.sceneRevision, "scene revision alone must not distinguish these accounts");
    const game = await fixture.open();
    try {
      assert.deepEqual(await game.player.submit(oldSkip), oldReceipt, "retrying an accepted old command must only replay its receipt");
      assert.deepEqual(await game.player.snapshot(), second);

      const stale = await game.player.submit({ ...oldSkip, key: "stale-skip-with-new-key" });
      assert.equal(stale.status, "conflict", "a stale account target must be rejected independently of the command key");
      assert.deepEqual(await game.player.snapshot(), second, "rejecting the stale skip must not publish the second account");
      assert.deepEqual(await replayedText(game), [firstAction, observations[0], secondAction]);

      const previousId = narrationId(first);
      const currentId = narrationId(second);
      assert.ok(previousId && currentId && previousId !== currentId, "each eligible account needs a distinct opaque ID");
      const pausedEvent = (await replayThrough(game.player, second.cursor)).at(-1);
      assert.ok(pausedEvent?.kind === "state" && pausedEvent.state.floor === "paused");
      assert.equal(narrationId(pausedEvent.state), currentId);

      const matching = skipCommand(second, "skip-second-account");
      const receipt = await game.player.submit(matching);
      assert.equal(receipt.status, "accepted");
      const finished = await game.player.snapshot();
      assert.equal(finished.floor, "human");
      assert.equal(narrationId(finished), undefined);
      assert.deepEqual(await game.player.submit(matching), receipt);
      assert.deepEqual(await game.player.snapshot(), finished);
      assert.deepEqual(await replayedText(game), [firstAction, observations[0], secondAction, observations[1]]);
      script.assertHealthy();
      script.assertDone();
    } finally {
      await game.close();
    }
  });
}, 90_000);
