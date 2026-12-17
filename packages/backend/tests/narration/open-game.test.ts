import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { drain, gmTurn, replayedText, submit, withFixture } from "./fixture";

const hiddenWorld = "GM secret: the murderer hid the key beneath the third stair.";
const otherObservation = "Caldris alone hears the hidden latch click.";
const enter = "I step into the library.";
const direct = "The library is quiet. Miriam says, “Keep your voice down.”";
const question = "Would a clock here reveal when the murder happened?";
const clarification = "No. An ordinary working clock would only be decoration.";
const account = "A brass clock ticks softly on the mantel. Miriam says, “Keep your voice down.”";

const requestContext = z.object({
  request: z.object({
    id: z.string(),
    intent: z.object({ kind: z.literal("ask_gm"), text: z.string() }),
  }),
});

function narratorScope(grants: string[], wire: string) {
  assert.ok(grants.includes("narrate"), "the Narrator must be able to submit a finished account");
  assert.ok(grants.every((name) => name === "ask_gm" || name === "narrate"),
    `the Narrator must not have GM or character tools: ${grants.join(", ")}`);
  for (const secret of [hiddenWorld, otherObservation]) {
    assert.ok(!wire.includes(secret), `Narrator provider request leaked ${secret}`);
  }
}

test.skipIf(process.platform !== "linux")("without a Narrator the same scene is delivered directly", async () => {
  await withFixture({ narrator: false, world: hiddenWorld }, async (fixture) => {
    const { script } = fixture;
    const game = await fixture.open();
    try {
      const { requestID } = await submit(game, "enter", { kind: "perform_action", text: enter });
      script.stage(() => gmTurn(
        { name: "adjudicate", request: requestID, observations: [
          { to: "kael", text: direct }, { to: "caldris", text: otherObservation },
        ] },
        { name: "handoff" },
      ));
      await drain(game, script);
      expect((await game.player.snapshot()).transcript.map(({ text }) => text)).toEqual([enter, direct]);
      expect(await replayedText(game)).toEqual([enter, direct]);
    } finally {
      await game.close();
    }
  });
}, 90_000);

test.skipIf(process.platform !== "linux")("the Narrator clarifies a clue privately and the GM sees the clock the player saw", async () => {
  await withFixture({ narrator: true, world: hiddenWorld }, async (fixture) => {
    const { script } = fixture;
    const game = await fixture.open();
    try {
      const { requestID } = await submit(game, "enter", { kind: "perform_action", text: enter });
      script.stage(
        ({ context }) => {
          assert.ok(context.includes(enter));
          assert.ok(context.includes(hiddenWorld), "the GM fixture must actually receive the private world canary");
          return gmTurn(
            { name: "adjudicate", request: requestID, observations: [
              { to: "kael", text: direct }, { to: "caldris", text: otherObservation },
            ] },
            { name: "handoff" },
          );
        },
        async ({ context, grants, wire }) => {
          narratorScope(grants, wire);
          assert.ok(context.includes(direct), "the narrator must see the committed human observation");
          assert.ok(grants.includes("ask_gm"), "the Narrator must be able to clarify a detail");
          assert.deepEqual((await game.player.snapshot()).transcript.map(({ text }) => text), [enter],
            "do not expose the raw delivery in a snapshot");
          assert.deepEqual(await replayedText(game), [enter], "wait for a complete account before publishing");
          return { name: "ask_gm", input: { question } };
        },
        ({ context }) => {
          const { request } = requestContext.parse(JSON.parse(context));
          assert.equal(request.intent.text, question);
          return gmTurn({ name: "answer", request: request.id, text: clarification });
        },
        async ({ context, grants, wire }) => {
          narratorScope(grants, wire);
          assert.ok(context.includes(direct) && context.includes(clarification));
          assert.deepEqual(await replayedText(game), [enter], "do not publish the clarification or a partial account");
          return { name: "narrate", input: { text: account } };
        },
      );
      await drain(game, script);
      const snapshot = await game.player.snapshot();
      expect(snapshot.floor).toBe("human");
      expect(snapshot.transcript.map(({ text }) => text)).toEqual([enter, account]);
      expect(await replayedText(game)).toEqual([enter, account]);
      expect(game.table.inspect().participants.find(({ participant }) => participant.id === "caldris")
        ?.inbox.map(({ text }) => text)).toEqual([otherObservation]);

      const examine = "I examine the brass clock.";
      const clockFact = "The brass clock is running.";
      const clockAccount = "The little brass hands sweep steadily onward.";
      const examineRequest = await submit(game, "examine", { kind: "perform_action", text: examine });
      script.stage(
        ({ context }) => {
          assert.ok(context.includes(examine));
          assert.ok(context.includes(account), "the GM needs the account the human actually saw before adjudicating");
          return gmTurn(
            { name: "adjudicate", request: examineRequest.requestID, observations: [{ to: "kael", text: clockFact }] },
            { name: "handoff" },
          );
        },
        ({ context, grants, wire }) => {
          narratorScope(grants, wire);
          assert.ok(context.includes(clockFact));
          assert.ok(context.includes(account), "the Narrator must retain its own presentation continuity");
          return { name: "narrate", input: { text: clockAccount } };
        },
      );
      await drain(game, script);

      const factualQuestion = "What hour does the clock show?";
      const factualAnswer = "It shows three o'clock.";
      const factual = await submit(game, "ask-hour", { kind: "ask_gm", text: factualQuestion });
      script.stage(({ context }) => {
        assert.ok(context.includes(factualQuestion));
        return gmTurn({ name: "answer", request: factual.requestID, text: factualAnswer });
      });
      await drain(game, script); // Any provider call beyond the direct GM answer fails this script.
      expect((await game.player.snapshot()).transcript.at(-1)).toMatchObject({ kind: "answer", text: factualAnswer });
      expect(await replayedText(game)).toEqual([enter, account, examine, clockAccount, factualQuestion, factualAnswer]);
    } finally {
      await game.close();
    }
  });
}, 90_000);

test.skipIf(process.platform !== "linux")("reopening and retrying failed narration does not roll or adjudicate twice", async () => {
  await withFixture({ narrator: true, world: hiddenWorld, dice: true }, async (fixture) => {
    const { script } = fixture;
    const action = "I try the stuck library door.";
    const stakes = "You may jam the library door.";
    const result = "The latch releases and the library door opens.";
    const final = "The latch yields with a click; the door swings inward.";
    const changedWorld = `${hiddenWorld}\nThe library door is now open.`;
    const game = await fixture.open();
    const { command, receipt, rolls } = await (async () => {
      try {
        const attempt = await submit(game, "open-door", { kind: "perform_action", text: action });
        script.stage(() => gmTurn(
          { name: "offer_check", request: attempt.requestID, difficulty: 2, stakes },
          { name: "handoff" },
        ));
        await drain(game, script);
        const check = (await game.player.snapshot()).activeCheck;
        assert.ok(check, "expected a direct check offer");
        expect(fixture.draws()).toBe(0);
        const accepted = await submit(game, "accept-stakes", { kind: "check_response", id: check.id, choice: "accept" });
        script.stage(
          () => gmTurn({ name: "roll_check", id: check.id }),
          () => gmTurn(
            { name: "adjudicate", request: accepted.requestID, world: changedWorld, observations: [{ to: "kael", text: result }] },
            { name: "handoff" },
          ),
          async ({ context, grants, wire }) => {
            narratorScope(grants, wire);
            assert.ok(context.includes(result));
            assert.equal(await game.store.readMarkdown({ kind: "world" }, { role: "gm" }), changedWorld);
            assert.ok(!(await game.store.pending()).some(({ id }) => id === accepted.requestID),
              "adjudication must be finished in storage before the Narrator starts");
            assert.deepEqual(await replayedText(game), [action, stakes]);
            return new Response("private provider diagnostics", { status: 503 });
          },
        );
        await drain(game, script);
        const paused = await game.player.snapshot();
        expect(paused.floor).toBe("paused");
        expect(paused.pauseReason).toBeTruthy();
        expect(JSON.stringify(paused)).not.toContain("private provider diagnostics");
        expect(await replayedText(game)).toEqual([action, stakes]);
        expect(fixture.draws()).toBe(1);
        const rolls = game.table.inspect().rolls;
        expect(rolls).toEqual([{ check: check.id, dice: [{ label: "fixture", value: 2 }] }]);
        return { ...accepted, rolls };
      } finally {
        await game.close();
      }
    })();

    const recovered = await fixture.open();
    try {
      expect((await recovered.player.snapshot()).floor).toBe("paused");
      script.stage(({ context, grants, wire }) => {
        narratorScope(grants, wire);
        assert.ok(context.includes(result), "retry from the already-committed observation");
        return { name: "narrate", input: { text: final } };
      });
      await recovered.table.resume();
      await drain(recovered, script);
      expect((await recovered.player.snapshot()).floor).toBe("human");
      expect(await recovered.table.submit(command)).toEqual(receipt);
      await drain(recovered, script);
      expect(fixture.draws()).toBe(1);
      expect(recovered.table.inspect().rolls).toEqual(rolls);
      expect(await recovered.store.readMarkdown({ kind: "world" }, { role: "gm" })).toBe(changedWorld);
      expect((await recovered.player.snapshot()).transcript.map(({ text }) => text)).toEqual([action, stakes, final]);
      expect(await replayedText(recovered)).toEqual([action, stakes, final]);
    } finally {
      await recovered.close();
    }
  });
}, 90_000);
