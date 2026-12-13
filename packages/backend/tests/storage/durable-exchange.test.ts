import { expect, test } from "bun:test";
import type { Decision, Document, MarkdownScope, Work } from "./contract";
import { withAdventure } from "./process-fixture";

const adjudication: Work = { id: "check-study-door", payload: { stakes: "The guard may hear." } };
const question = { text: "Did you see Tomas? [MIRIAM_QUESTION]" };
const answer = { requestId: "question-17", text: "He left through the side door. [MIRIAM_REPLY]" };
const privateQuestion: Work = {
  id: answer.requestId,
  payload: { from: "miriam", to: "gm", ...question },
};

test("a returned roll survives process death before adjudication without drawing again", async () => {
  await withAdventure(async ({ open }) => {
    const first = await open();
    expect(first.status).toBe("ready");
    expect(await first.commit({
      key: "accept-stakes", outcome: "accepted", enqueue: [adjudication],
    })).toEqual({ status: "committed", outcome: "accepted" });
    const operation = { kind: "roll", workId: adjudication.id, operationId: "pair-1" } as const;
    const firstRoll = await first.request({ ...operation, random: 0.25 }, "roll");
    expect(firstRoll).toEqual({
      kind: "roll", draws: 2,
      result: { groups: [{ label: "hope", rolls: [4] }, { label: "fear", rolls: [4] }], modifier: 0, total: 8 },
    });
    await first.kill();

    const reopened = await open();
    expect(reopened.status).toBe("ready");
    const retriedRoll = await reopened.request({ ...operation, random: 0.75 }, "roll");
    expect(retriedRoll).toEqual({ ...firstRoll, draws: 0 });
    expect((await reopened.request({ kind: "pending" }, "pending")).work).toEqual([adjudication]);
    const newRoll = await reopened.request({ ...operation, operationId: "pair-2", random: 0.75 }, "roll");
    expect(newRoll.draws).toBe(2);
    expect(newRoll.result).not.toEqual(firstRoll.result);
  });
}, 10_000);

test("only its character can read a persisted private journal after restart", async () => {
  await withAdventure(async ({ open }) => {
    const document = { kind: "character-journal", owner: "caldris" } satisfies Document;
    const journal = "# Caldris\nI suspect they hid the key. [CALDRIS_JOURNAL]\n";
    const first = await open();
    expect(first.status).toBe("ready");
    expect(await first.commit({
      key: "caldris-private-thought", outcome: null,
      edits: [{ document, before: null, after: journal }],
    })).toEqual({ status: "committed", outcome: null });
    await first.kill();

    const reopened = await open();
    expect(reopened.status).toBe("ready");
    const read = async (scope: MarkdownScope) => (
      await reopened.request({ kind: "markdown", document, scope }, "markdown")
    ).text;
    expect(await read({ role: "character", character: "caldris" })).toBe(journal);
    expect(await read({ role: "gm" })).toBeNull();
    for (const character of ["miriam", "kael", "guard"]) {
      expect(await read({ role: "character", character })).toBeNull();
    }
    expect(await read({ role: "narrator", human: "kael" })).toBeNull();
  });
}, 10_000);

test("an unread private delivery survives restart without appearing in another outbox", async () => {
  await withAdventure(async ({ open }) => {
    const whisper = { text: "We need to leave. [KAEL_ONLY]" };
    const glimpse = { text: "They exchanged a glance. [CALDRIS_ONLY]" };
    const first = await open();
    expect(first.status).toBe("ready");
    expect(await first.commit({
      key: "library-whisper", outcome: null,
      deliveries: [{ to: "kael", payload: whisper }, { to: "caldris", payload: glimpse }],
    })).toEqual({ status: "committed", outcome: null });
    await first.kill();

    const reopened = await open();
    expect(reopened.status).toBe("ready");
    const kael = await reopened.replay("kael");
    const caldris = await reopened.replay("caldris");
    expect({ kael: kael.map(({ payload }) => payload), caldris: caldris.map(({ payload }) => payload) })
      .toEqual({ kael: [whisper], caldris: [glimpse] });
    for (const viewer of ["gm", "miriam", "guard", "narrator"]) {
      expect(await reopened.replay(viewer)).toEqual([]);
    }
    expect(await reopened.replay("kael")).toEqual(kael);
    for (const { cursor } of kael) expect(await reopened.replay("kael", cursor)).toEqual([]);
    expect(await reopened.replay("caldris")).toEqual(caldris);
  });
}, 10_000);

test("an interrupted question keeps its request ID and its addressed reply across two restarts", async () => {
  await withAdventure(async ({ open }) => {
    const ask: Decision = {
      key: "miriam-asks", outcome: { requestId: privateQuestion.id },
      enqueue: [privateQuestion],
    };
    const first = await open();
    expect(first.status).toBe("ready");
    expect(await first.commit(ask)).toEqual({ status: "committed", outcome: ask.outcome });
    await first.kill();

    const reopened = await open();
    expect(reopened.status).toBe("ready");
    const { work } = await reopened.request({ kind: "pending" }, "pending");
    expect(work).toEqual([privateQuestion]);
    const [resumed] = work;
    if (!resumed) throw new Error("The question did not survive the interruption");
    const reply: Decision = {
      key: `reply-${resumed.id}`, outcome: { requestId: resumed.id },
      complete: [resumed.id],
      deliveries: [{ to: "miriam", payload: { ...answer, requestId: resumed.id } }],
    };
    expect(await reopened.commit(reply)).toEqual({ status: "committed", outcome: reply.outcome });
    await reopened.kill();

    const afterReply = await open();
    expect(afterReply.status).toBe("ready");
    expect((await afterReply.request({ kind: "pending" }, "pending")).work).toEqual([]);
    expect(await afterReply.commit(ask)).toEqual({ status: "committed", outcome: ask.outcome });
    expect(await afterReply.commit(reply)).toEqual({ status: "committed", outcome: reply.outcome });
    expect((await afterReply.request({ kind: "pending" }, "pending")).work).toEqual([]);
    expect((await afterReply.replay("miriam")).map(({ payload }) => payload)).toEqual([answer]);
    for (const viewer of ["kael", "caldris", "guard", "narrator"]) {
      expect(await afterReply.replay(viewer)).toEqual([]);
    }
  });
}, 10_000);
