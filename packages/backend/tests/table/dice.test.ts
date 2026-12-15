import { expect, test } from "bun:test";
import {
  openTable, restoreTable, type Agent, type HumanIntent, type OpenTableOptions, type Participant, type Table,
  type ToolResult,
} from "../../src/table/index";

const participants: readonly Participant[] = [
  { id: "gm", name: "GM", role: "gm", controller: "agent" },
  { id: "kael", name: "Kael", role: "character", controller: "human" },
];

const damage = {
  name: "roll_dice", id: "damage", groups: [{ count: 2, sides: 6, label: "Damage", modifier: 3 }],
} as const;
const healing = {
  name: "roll_dice", id: "healing", groups: [{ count: 1, sides: 4, label: "Healing", modifier: -2 }],
} as const;

function submit(table: Table, key: string, intent: HumanIntent) {
  return table.submit({ key, expectedRevision: table.inspect().sceneRevision, intent });
}

function startAction(table: Table, key = "action") {
  const receipt = submit(table, key, { kind: "perform_action", text: "I strike the training dummy." });
  if (!receipt.ok || !receipt.id) throw new Error("The action was not queued");
  return receipt.id;
}

test("the GM can roll multiple labeled groups and identical specs under distinct IDs", async () => {
  const values = [0, 0.999, 0.25, 0.5, 0.25, 0.5, 0.999, 0];
  let draws = 0;
  const results: ToolResult[] = [];
  const table = await openTable({
    participants,
    system: "freeform",
    random: () => values[draws++] ?? 0,
    agents: {
      async gm({ call, request }) {
        if (!request) throw new Error("Missing action");
        const combined = {
          ...damage,
          groups: [...damage.groups, ...healing.groups, { count: 1, sides: 8 }],
        };
        results.push(await call(combined));
        results.push(await call({ ...combined, id: "extra-damage" }));
        results.push(await call(combined));
        results.push(await call({ ...combined, groups: damage.groups }));
        await call({ name: "adjudicate", request: request.id, world: "The dummy is dented." });
      },
    },
  });
  startAction(table);
  expect(await table.step()).toBe("gm");

  const [combined, extra, replay, conflict] = results;
  expect(combined).toMatchObject({
    ok: true,
    diceRoll: {
      id: "damage",
      groups: [
        { label: "Damage", sides: 6, faces: [1, 6], modifier: 3, total: 10 },
        { label: "Healing", sides: 4, faces: [2], modifier: -2, total: 0 },
        { sides: 8, faces: [5], modifier: 0, total: 5 },
      ],
      total: 15,
    },
  });
  expect(extra).toMatchObject({
    ok: true,
    diceRoll: {
      id: "extra-damage",
      groups: [
        { label: "Damage", sides: 6, faces: [2, 4], modifier: 3, total: 9 },
        { label: "Healing", sides: 4, faces: [4], modifier: -2, total: 2 },
        { sides: 8, faces: [1], modifier: 0, total: 1 },
      ],
      total: 12,
    },
  });
  expect(replay).toEqual(combined);
  expect(conflict).toMatchObject({ ok: false });
  expect(draws).toBe(8);
  expect(table.inspect()).toMatchObject({ checks: [], rolls: [], world: "The dummy is dented." });
});

test("invalid dice requests do not draw or reserve a roll ID", async () => {
  const invalidGroups = [
    [],
    [{ count: 0, sides: 6 }],
    [{ count: 1.5, sides: 6 }],
    [{ count: 1_000_000, sides: 6 }],
    [{ count: 1, sides: 1 }],
    [{ count: 1, sides: 6.5 }],
    [{ count: 1, sides: 1_000_000 }],
    [{ count: 1, sides: 6, modifier: -1.5 }],
    [{ count: 1, sides: 6, modifier: -1_000_000 }],
    [{ count: 1, sides: 6, label: "x".repeat(4096) }],
    [{ count: 1, sides: 6, faces: [6] }],
    Array.from({ length: 1024 }, () => ({ count: 1, sides: 6 })),
  ];
  let draws = 0;
  const rejected: boolean[] = [];
  const valid: ToolResult[] = [];
  const table = await openTable({
    participants,
    system: "freeform",
    random: () => {
      if (++draws > 2) throw new Error("Unexpected draw");
      return 0.5;
    },
    agents: {
      async gm({ call, request }) {
        if (!request) throw new Error("Missing action");
        for (const groups of invalidGroups) {
          rejected.push(!(await call({ ...damage, groups })).ok);
        }
        rejected.push(!(await call({ ...damage, id: "" })).ok);
        valid.push(await call(damage));
        await call({ name: "adjudicate", request: request.id, world: "The dummy is dented." });
      },
    },
  });
  startAction(table);
  expect(await table.step()).toBe("gm");
  expect(rejected).toEqual(Array<boolean>(invalidGroups.length + 1).fill(true));
  expect(valid).toMatchObject([{ ok: true, diceRoll: { total: 11 } }]);
  expect(draws).toBe(2);
  expect(table.inspect().pending).toEqual([]);
});

test("an agent character cannot draw auxiliary dice", async () => {
  let draws = 0;
  const results: ToolResult[] = [];
  const table = await openTable({
    participants: [...participants, { id: "miriam", name: "Miriam", role: "character", controller: "agent" }],
    system: "freeform",
    random: () => { draws++; return 0; },
    agents: {
      async gm({ call }) { await call({ name: "invite", character: "miriam" }); },
      async miriam({ call }) { results.push(await call(damage)); },
    },
  });
  expect(submit(table, "wait", { kind: "wait" }).ok).toBe(true);
  expect(await table.step()).toBe("gm");
  expect(await table.step()).toBe("miriam");
  expect(results).toMatchObject([{ ok: false }]);
  expect(draws).toBe(0);
});

test("a paused GM can retry a roll, but a later request can reuse the same ID for a fresh draw", async () => {
  const values = [0.999, 0];
  let draws = 0;
  const results: ToolResult[] = [];
  const table = await openTable({
    participants,
    system: "freeform",
    random: () => values[draws++] ?? 0.5,
    agents: {
      async gm({ call, request }) {
        if (!request) throw new Error("Missing action");
        results.push(await call(healing));
        if (results.length === 1) throw new Error("Interrupted after rolling");
        await call({ name: "adjudicate", request: request.id, world: `Resolved ${request.id}.` });
      },
    },
  });
  startAction(table);
  expect(await table.step()).toBe("gm");
  expect(table.inspect().floor).toBe("paused");
  expect(results[0]).toMatchObject({ ok: true, diceRoll: { total: 2 } });
  expect(draws).toBe(1);

  table.resume();
  expect(await table.step()).toBe("gm");
  expect(table.inspect().pending).toEqual([]);
  expect(results[1]).toEqual(results[0]);
  expect(draws).toBe(1);

  startAction(table, "second-action");
  expect(await table.step()).toBe("gm");
  expect(results[2]).toMatchObject({ ok: true, diceRoll: { total: -1 } });
  expect(draws).toBe(2);
});

test("durable dice commit before reaching the GM and replay by ID after a restart", async () => {
  type Persist = NonNullable<OpenTableOptions["durableDiceRoll"]>;
  const journal = new Map<string, Awaited<ReturnType<Persist>>>();
  const started = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const persist: Persist = async (requestId, rollId, produce) => {
    const key = JSON.stringify([requestId, rollId]);
    const existing = journal.get(key);
    if (existing) return structuredClone(existing);
    const value = produce();
    started.resolve();
    await commit.promise;
    journal.set(key, structuredClone(value));
    return value;
  };
  const beforeCrash: ToolResult[] = [];
  const committedOnReceipt: number[] = [];
  let draws = 0;
  const original = await openTable({
    participants,
    system: "freeform",
    random: () => [0, 0.999, 0.75][draws++] ?? 0,
    durableDiceRoll: persist,
    agents: {
      async gm({ call }) {
        beforeCrash.push(await call(damage));
        committedOnReceipt.push(journal.size);
        beforeCrash.push(await call(healing));
        committedOnReceipt.push(journal.size);
        throw new Error("Interrupted after both rolls, before adjudication");
      },
    },
  });
  startAction(original);
  const checkpoint = original.inspect();
  const step = original.step();
  try {
    expect(await Promise.race([started.promise.then(() => "saving"), step])).toBe("saving");
    expect(journal.size).toBe(0);
    expect(beforeCrash).toEqual([]);
  } finally {
    commit.resolve();
    await step;
  }
  expect(original.inspect().floor).toBe("paused");
  expect(journal.size).toBe(2);
  expect(draws).toBe(3);
  expect(committedOnReceipt).toEqual([1, 2]);
  expect(beforeCrash.map(({ ok }) => ok)).toEqual([true, true]);

  let restartDraws = 0;
  const restoredResults: ToolResult[] = [];
  const restored = await restoreTable(checkpoint, {
    durableDiceRoll: persist,
    random: () => { restartDraws++; return 0.5; },
    agents: {
      async gm({ call, request }) {
        if (!request) throw new Error("Missing restored action");
        restoredResults.push(await call({ ...damage, groups: [{ ...damage.groups[0], modifier: -3 }] }));
        // The same rolls may be requested in a different order after a restart.
        restoredResults.push(await call(healing));
        restoredResults.push(await call(damage));
        await call({ name: "adjudicate", request: request.id, world: "The dummy is dented." });
      },
    },
  });
  expect(await restored.step()).toBe("gm");
  expect(restoredResults[0]).toMatchObject({ ok: false });
  expect(restoredResults.slice(1)).toEqual([beforeCrash[1], beforeCrash[0]]);
  expect(restartDraws).toBe(0);
  expect(journal.size).toBe(2);
  expect(restored.inspect()).toMatchObject({ pending: [], world: "The dummy is dented." });
});

const checkSystems = [
  { system: "apocrypha", dice: [{ label: "hope", value: 10 }, { label: "fear", value: 4 }] },
  { system: "daggerheart", dice: [{ label: "hope", value: 10 }, { label: "fear", value: 4 }] },
  { system: "d20", dice: [{ label: "d20", value: 16 }] },
];

for (const { system, dice } of checkSystems) {
  test(`${system} still requires check acceptance and auxiliary dice cannot replace or reroll a check`, async () => {
    let draws = 0;
    const values = [0, 0.75, 0.25];
    const beforeAcceptance: ToolResult[] = [];
    const auxiliary: ToolResult[] = [];
    const blockedOutcome: ToolResult[] = [];
    const checks: ToolResult[] = [];
    const gm: Agent = async ({ request, call }) => {
      if (!request) throw new Error("Missing action or acceptance");
      if (request.intent.kind === "perform_action") {
        const offer = await call({ name: "offer_check", request: request.id, difficulty: 14, stakes: "The strike may miss." });
        if (!offer.ok || !offer.id) throw new Error("Missing check offer");
        beforeAcceptance.push(await call({ name: "roll_check", id: offer.id }));
        return;
      }
      if (request.intent.kind !== "check_response") return;
      const id = request.intent.id;
      const adjudicate = { name: "adjudicate", request: request.id, world: "The strike lands." };
      // A matching caller ID must not turn an auxiliary roll into a check roll.
      const bonus = { ...healing, id };
      auxiliary.push(await call(bonus));
      blockedOutcome.push(await call(adjudicate));
      checks.push(await call({ name: "roll_check", id }));
      auxiliary.push(await call(bonus));
      checks.push(await call({ name: "roll_check", id }));
      await call(adjudicate);
    };
    const table = await openTable({ participants, system, random: () => values[draws++] ?? 0, agents: { gm } });
    startAction(table);
    expect(await table.step()).toBe("gm");
    expect(beforeAcceptance).toMatchObject([{ ok: false }]);
    expect(draws).toBe(0);
    expect(table.inspect().rolls).toEqual([]);

    const [offered] = table.humanView().checks;
    if (!offered) throw new Error("The GM did not offer a check");
    expect(submit(table, "accept", { kind: "check_response", id: offered.id, choice: "accept" }).ok).toBe(true);
    expect(await table.step()).toBe("gm");
    expect(blockedOutcome).toMatchObject([{ ok: false }]);
    expect(auxiliary).toHaveLength(2);
    expect(auxiliary[0]).toMatchObject({ ok: true, diceRoll: { groups: [{ faces: [1] }] } });
    expect(auxiliary[1]).toEqual(auxiliary[0]);
    expect(checks).toEqual([
      { ok: true, roll: { check: offered.id, dice } },
      { ok: true, roll: { check: offered.id, dice } },
    ]);
    expect(draws).toBe(dice.length + 1);
    expect(table.inspect()).toMatchObject({
      rolls: [{ check: offered.id, dice }], pending: [], world: "The strike lands.",
    });
  });
}
