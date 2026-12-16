import { expect, test } from "bun:test";
import {
  openTable, restoreTable, type Agent, type HumanIntent, type OpenTableOptions, type Participant, type Table,
  type ToolResult,
} from "../../src/table/index";

const cast: readonly Participant[] = [
  { id: "gm", name: "GM", role: "gm", controller: "agent" },
  { id: "kael", name: "Kael", role: "character", controller: "human" },
  { id: "miriam", name: "Miriam", role: "character", controller: "agent" },
  { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
  { id: "hidden-witness", name: "Hidden Witness", role: "character", controller: "agent" },
];

function open(options: Omit<OpenTableOptions, "participants">) {
  return openTable({ participants: cast, ...options });
}

function submit(table: Table, key: string, intent: HumanIntent) {
  return table.submit({ expectedRevision: table.inspect().sceneRevision, key, intent });
}

test("the default exchange allows work before five minutes and pauses at five minutes", async () => {
  const initial = await open({ system: "freeform" });
  const receipt = submit(initial, "slow-exchange", { kind: "perform_action", text: "I open the door." });
  if (!receipt.ok || !receipt.id) throw new Error("The action was not queued");
  const state = initial.inspect();
  // Simulate time already charged by earlier activations without waiting.
  state.budget.elapsedMs = 280_000;
  let activations = 0;
  const table = await restoreTable(state, {
    async runAgent({ call, request }) {
      activations++;
      if (!request) throw new Error("Missing action");
      await call({ name: "adjudicate", request: request.id, world: "The door is open." });
      await call({ name: "handoff" });
    },
  });
  expect(await table.step()).toBe("gm");
  expect(table.inspect()).toMatchObject({ world: "The door is open.", floor: "human", pending: [] });

  state.budget.elapsedMs = 300_000;
  const expired = await restoreTable(state, {
    runAgent() { activations++; },
  });
  expect(await expired.step()).toBeNull();
  expect(activations).toBe(1);
  expect(expired.inspect()).toMatchObject({
    floor: "paused", pauseReason: "Exchange time budget reached", pending: [{ id: receipt.id }],
  });
});

test("the default exchange allows exactly twelve activations, counting the GM", async () => {
  const table = await open({
    system: "freeform",
    agents: {
      async gm({ call, request }) {
        if (!request) throw new Error("Missing GM request");
        if (request.intent.kind === "wait") {
          await call({ name: "invite", character: "caldris" });
        } else {
          await call({ name: "answer", request: request.id, text: "Ask about another shelf." });
        }
      },
      async caldris({ call }) {
        await call({ name: "intent", intent: { kind: "ask_gm", text: "What is on this shelf?" } });
      },
    },
  });
  expect(submit(table, "browse-library", { kind: "wait" }).ok).toBe(true);
  for (let pair = 0; pair < 6; pair++) {
    expect(await table.step()).toBe("gm");
    expect(await table.step()).toBe("caldris");
  }
  expect(table.inspect()).toMatchObject({
    floor: "paused", pauseReason: "Exchange activation budget reached",
    budget: { activations: 12 }, pending: [{ from: "caldris" }],
  });
  expect(await table.step()).toBeNull();
  table.resume();
  expect(await table.step()).toBe("gm");
  expect(table.inspect().budget.activations).toBe(1);
});

test("an explicit short exchange deadline aborts the role and rejects late writes", async () => {
  const cancelled = Promise.withResolvers<AbortSignal>();
  const late = Promise.withResolvers<() => Promise<ToolResult>>();
  const table = await open({
    system: "freeform",
    world: "The door is closed.",
    elapsedBudgetMs: 20,
    async runAgent({ signal, call, request }) {
      if (!request) throw new Error("Missing action");
      late.resolve(() => call({ name: "adjudicate", request: request.id, world: "The door is open." }));
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          cancelled.resolve(signal);
          resolve();
        }, { once: true });
      });
    },
  });
  const receipt = submit(table, "short-exchange", { kind: "perform_action", text: "I open the door." });
  if (!receipt.ok || !receipt.id) throw new Error("The action was not queued");
  expect(await table.step()).toBe("gm");
  expect((await cancelled.promise).aborted).toBe(true);
  const write = await late.promise;
  expect((await write()).ok).toBe(false);
  expect(table.inspect()).toMatchObject({
    world: "The door is closed.", floor: "paused", pauseReason: "Exchange time budget reached",
    pending: [{ id: receipt.id }],
  });
}, 1_000);

test("TABLE-01: addressing a hidden or unknown ID does not disclose the roster", async () => {
  async function attempt(to: string) {
    const addressed: string[] = [];
    const table = await open({
      system: "freeform",
      agents: {
        async gm(activation) {
          const { request } = activation;
          if (request?.intent.kind !== "say" || !request.intent.to) return;
          addressed.push(request.intent.to);
          await activation.call({ name: "observe", to: "kael", text: "No one answers." });
        },
      },
    });
    expect(table.humanView().inbox).toEqual([]);
    const receipt = submit(table, "guess", { kind: "say", text: "Can you hear me?", to });
    const activation = await table.step();
    return { receipt, activation, addressed, inbox: table.humanView().inbox.map(({ text }) => text) };
  }

  const hidden = await attempt("hidden-witness");
  const unknown = await attempt("unknown-witness");
  expect(hidden.receipt.ok).toBe(true);
  expect(unknown.receipt).toEqual(hidden.receipt);
  expect([hidden.activation, unknown.activation]).toEqual(["gm", "gm"]);
  expect(hidden.addressed).toEqual(["hidden-witness"]);
  expect(unknown.addressed).toEqual(["unknown-witness"]);
  expect(hidden.inbox).toEqual(["No one answers."]);
  expect(unknown.inbox).toEqual(hidden.inbox);
});

test("TABLE-02: a private GM answer does not release the human intervention floor", async () => {
  const answer = "Kael alone recognizes the blue seal.";
  const worldSecret = "A concealed passage opens under the rug.";
  const table = await open({
    system: "freeform",
    world: worldSecret,
    agents: {
      async gm(activation) {
        const { request } = activation;
        if (request?.intent.kind === "wait") {
          await activation.call({ name: "invite", character: "miriam" });
          await activation.call({ name: "invite", character: "caldris" });
        } else if (request?.intent.kind === "ask_gm") {
          await activation.call({ name: "answer", request: request.id, text: answer });
        }
      },
      miriam: () => {},
      caldris: () => {},
    },
  });
  const wait = submit(table, "wait", { kind: "wait" });
  if (!wait.ok || !wait.id) throw new Error("The human Wait was not queued");
  expect(await table.step()).toBe("gm");
  const { inbox } = table.humanView();
  expect(inbox).toHaveLength(1);
  const [waitFeedback] = inbox;
  expect(waitFeedback).toMatchObject({ kind: "observation", to: "kael", request: wait.id });
  expect(waitFeedback.text.trim().length).toBeGreaterThan(0);
  expect(waitFeedback.text.length).toBeLessThanOrEqual(200);
  expect(waitFeedback.text).not.toMatch(/concealed passage|miriam|caldris/i);
  expect(await table.step()).toBe("miriam");
  expect(table.humanView().floor).toBe("human");
  expect(table.inspect().invitations.map(({ character }) => character)).toEqual(["caldris"]);

  const question = submit(table, "question", { kind: "ask_gm", text: "Do I recognize the seal?" });
  if (!question.ok || !question.id) throw new Error("The human question was not queued");
  expect(await table.step()).toBe("gm");
  expect(table.humanView().inbox).toEqual([
    waitFeedback,
    { id: expect.any(String), kind: "answer", to: "kael", request: question.id, text: answer },
  ]);
  expect(table.inspect().participants.filter(({ participant }) => participant.id !== "kael")
    .flatMap(({ inbox }) => inbox)).toEqual([]);
  expect(table.humanView().floor).toBe("human");
  expect(await table.step()).toBeNull();
  expect(submit(table, "continue", { kind: "continue" }).ok).toBe(true);
  expect(await table.step()).toBe("caldris");
});

async function acceptDrawerCheck(table: Table) {
  expect(submit(table, "attempt", { kind: "perform_action", text: "Open the locked drawer." }).ok).toBe(true);
  expect(await table.step()).toBe("gm");
  const [offered] = table.humanView().checks;
  if (!offered) throw new Error("The GM did not offer a check");
  const accepted = submit(table, "accept", { kind: "check_response", id: offered.id, choice: "accept" });
  if (!accepted.ok || !accepted.id) throw new Error("The check acceptance was not queued");
  return { checkId: offered.id, requestId: accepted.id };
}

const stakes = "On failure, the guard hears the drawer.";
const outcome = "The drawer opens.";

test("TABLE-03: after a GM failure, a recorded roll cannot be refused or drawn again", async () => {
  let draws = 0;
  let attempts = 0;
  const refusals: ToolResult[] = [];
  const rolls: ToolResult[] = [];
  const table = await open({
    system: "apocrypha",
    random: () => (++draws === 1 ? 0.75 : 0.25),
    agents: {
      async gm(activation) {
        const { request } = activation;
        if (request?.intent.kind === "perform_action") {
          await activation.call({ name: "offer_check", request: request.id, difficulty: 14, stakes });
        } else if (request?.intent.kind === "check_response") {
          if (attempts++ === 0) {
            rolls.push(await activation.call({ name: "roll_check", id: request.intent.id }));
            throw new Error("Scripted interruption after the roll");
          }
          refusals.push(await activation.call({ name: "refuse", request: request.id, reason: "Ignore the roll." }));
          rolls.push(await activation.call({ name: "roll_check", id: request.intent.id }));
          await activation.call({ name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }] });
        }
      },
    },
  });
  const { checkId, requestId } = await acceptDrawerCheck(table);
  expect(await table.step()).toBe("gm");
  const suspended = table.inspect();
  expect(suspended.floor).toBe("paused");
  expect(suspended.pending.map(({ id }) => id)).toEqual([requestId]);
  expect(suspended.rolls).toEqual([{ check: checkId, dice: [
    { label: "hope", value: 10 }, { label: "fear", value: 4 },
  ] }]);
  expect(draws).toBe(2);
  table.resume();
  expect(await table.step()).toBe("gm");
  expect(refusals.map(({ ok }) => ok)).toEqual([false]);
  expect(rolls.map((receipt) => receipt.ok ? receipt.roll : null)).toEqual([suspended.rolls[0], suspended.rolls[0]]);
  expect(draws).toBe(2);
  expect(table.inspect().rolls).toEqual(suspended.rolls);
  expect(table.humanView().inbox.map(({ text }) => text)).toEqual([stakes, outcome]);
});

test("TABLE-04: an empty GM activation leaves the action resumable", async () => {
  let resolveAction = false;
  const table = await open({
    system: "freeform",
    agents: {
      async gm(activation) {
        const { request } = activation;
        if (!resolveAction || request?.intent.kind !== "perform_action") return;
        await activation.call({ name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }] });
      },
    },
  });
  expect(submit(table, "attempt", { kind: "perform_action", text: "Open the drawer." }).ok).toBe(true);
  const pending = table.inspect().pending;
  expect(pending).toHaveLength(1);
  expect(await table.step()).toBe("gm");
  expect(table.inspect().pending).toEqual(pending);
  expect(table.humanView().floor).toBe("paused");
  expect(table.humanView().inbox).toEqual([]);
  resolveAction = true;
  table.resume();
  expect(await table.step()).toBe("gm");
  expect(table.inspect().pending).toEqual([]);
  expect(table.humanView().inbox.map(({ text }) => text)).toEqual([outcome]);
});

test("TABLE-04: submitting the unchanged empty world as adjudication leaves the action resumable", async () => {
  let reportOutcome = false;
  const table = await open({
    system: "freeform",
    world: "",
    agents: {
      async gm(activation) {
        const { request } = activation;
        if (request?.intent.kind !== "perform_action") return;
        await activation.call(reportOutcome
          ? { name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }] }
          : { name: "adjudicate", request: request.id, world: "", observations: [] });
      },
    },
  });
  expect(submit(table, "attempt", { kind: "perform_action", text: "Open the drawer." }).ok).toBe(true);
  const pending = table.inspect().pending;
  expect(pending).toHaveLength(1);
  expect(await table.step()).toBe("gm");
  expect(table.inspect().world).toBe("");
  expect(table.inspect().pending).toEqual(pending);
  expect(table.humanView().floor).toBe("paused");
  expect(table.humanView().inbox).toEqual([]);

  reportOutcome = true;
  table.resume();
  expect(await table.step()).toBe("gm");
  expect(table.inspect().pending).toEqual([]);
  expect(table.humanView().inbox.map(({ text }) => text)).toEqual([outcome]);
});

test("TABLE-04: rolling without an outcome leaves the accepted check resumable", async () => {
  let resolveCheck = false;
  let draws = 0;
  const table = await open({
    system: "apocrypha",
    random: () => {
      draws++;
      return 0.5;
    },
    agents: {
      async gm(activation) {
        const { request } = activation;
        if (request?.intent.kind === "perform_action") {
          await activation.call({ name: "offer_check", request: request.id, difficulty: 14, stakes });
        } else if (request?.intent.kind === "check_response") {
          await activation.call({ name: "roll_check", id: request.intent.id });
          if (resolveCheck) {
            await activation.call({ name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }] });
          }
        }
      },
    },
  });
  const { requestId } = await acceptDrawerCheck(table);
  expect(await table.step()).toBe("gm");
  const suspended = table.inspect();
  expect(suspended.pending.map(({ id }) => id)).toEqual([requestId]);
  expect(suspended.floor).toBe("paused");
  expect(suspended.rolls).toHaveLength(1);
  expect(table.humanView().inbox.map(({ text }) => text)).toEqual([stakes]);
  resolveCheck = true;
  table.resume();
  expect(await table.step()).toBe("gm");
  expect(table.inspect().pending).toEqual([]);
  expect(table.inspect().rolls).toEqual(suspended.rolls);
  expect(draws).toBe(2);
  expect(table.humanView().inbox.map(({ text }) => text)).toEqual([stakes, outcome]);
});

test("TABLE-05: shipped Apocrypha GM instructions name resolvable references", async () => {
  const visited = new Set<string>();
  const unresolved: string[] = [];
  const table = await open({
    system: "apocrypha",
    agents: {
      async gm(activation) {
        async function follow(source: string, markdown: string) {
          // These instructions format IDs as inline code. Tool names use underscores.
          for (const [quoted] of markdown.matchAll(/`[a-z][a-z0-9-]*`/g)) {
            const id = quoted.slice(1, -1);
            if (visited.has(id)) continue;
            visited.add(id);
            const result = await activation.call({ name: "system_reference", id });
            if (result.ok && result.text?.trim()) await follow(id, result.text);
            else unresolved.push(`${source} -> ${id}`);
          }
        }
        await follow("GM introduction", activation.introduction);
      },
    },
  });
  expect(submit(table, "consult", { kind: "wait" }).ok).toBe(true);
  expect(await table.step()).toBe("gm");
  expect([...visited]).toContain("gm-guide");
  expect([...visited]).toContain("rules");
  expect([...visited]).toContain("combat");
  expect([...visited]).toContain("adversaries");
  expect(unresolved).toEqual([]);
});

type DurableRoll = (requestId: string, checkId: string, produce: () => number[]) => Promise<number[]>;

function drawerAgent(afterRoll: (result: ToolResult) => void): Agent {
  return async (activation) => {
    const { request } = activation;
    if (request?.intent.kind === "perform_action") {
      await activation.call({ name: "offer_check", request: request.id, difficulty: 14, stakes });
    } else if (request?.intent.kind === "check_response" && request.intent.choice === "accept") {
      const result = await activation.call({ name: "roll_check", id: request.intent.id });
      afterRoll(result);
      await activation.call({ name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }] });
    }
  };
}

test("openTable awaits durable rolls before the GM sees dice or adjudicates", async () => {
  const started = Promise.withResolvers<{ requestId: string; checkId: string }>();
  const commit = Promise.withResolvers<void>();
  const rolls: ToolResult[] = [];
  const persisted: number[][] = [];
  let draws = 0;
  const durableRoll: DurableRoll = async (requestId, checkId, produce) => {
    const values = produce();
    started.resolve({ requestId, checkId });
    await commit.promise;
    persisted.push(values);
    return values;
  };
  // The extra option is structurally typed so the pre-hook build fails at runtime, not on import or typecheck.
  const options = {
    system: "apocrypha",
    random: () => (++draws === 1 ? 0.75 : 0.25),
    agents: { gm: drawerAgent((roll) => rolls.push(roll)) },
    durableRoll,
  };
  const table = await open(options);
  const { checkId, requestId } = await acceptDrawerCheck(table);
  const step = table.step();
  try {
    const boundary = await Promise.race([started.promise, step.then(() => null)]);
    expect(boundary).toEqual({ requestId, checkId });
    expect(draws).toBe(2);
    expect(persisted).toEqual([]);
    expect(rolls).toEqual([]);
    expect(table.humanView().inbox.map(({ text }) => text)).toEqual([stakes]);
  } finally {
    commit.resolve();
    await step;
  }
  const expectedRoll = { check: checkId, dice: [{ label: "hope", value: 10 }, { label: "fear", value: 4 }] };
  expect(persisted).toHaveLength(1);
  expect(rolls.map((result) => result.ok ? result.roll : null)).toEqual([expectedRoll]);
  expect(table.inspect().pending).toEqual([]);
  expect(table.inspect().rolls).toEqual([expectedRoll]);
  expect(table.humanView().inbox.map(({ text }) => text)).toEqual([stakes, outcome]);
});

test("restoreTable reuses a durable roll after GM failure before adjudication was saved", async () => {
  const journal = new Map<string, number[]>();
  let freshDraws = 0;
  let retryDraws = 0;
  const operationCalls: { requestId: string; checkId: string }[] = [];
  const durableRoll: DurableRoll = (requestId, checkId, produce) => {
    operationCalls.push({ requestId, checkId });
    const key = JSON.stringify([requestId, checkId]);
    const values = journal.get(key) ?? produce();
    journal.set(key, values);
    return Promise.resolve([...values]);
  };
  const beforeCrash: ToolResult[] = [];
  const originalOptions = {
    system: "apocrypha",
    random: () => (++freshDraws === 1 ? 0.75 : 0.25),
    agents: {
      gm: drawerAgent((roll) => {
        beforeCrash.push(roll);
        throw new Error("Scripted crash after the GM received a durable roll");
      }),
    },
    durableRoll,
  };
  const original = await open(originalOptions);
  const { requestId, checkId } = await acceptDrawerCheck(original);
  // The operation journal can be ahead of the last committed Table snapshot.
  const checkpoint = original.inspect();
  expect(checkpoint.rolls).toEqual([]);
  expect(await original.step()).toBe("gm");
  expect(original.humanView().floor).toBe("paused");
  expect(freshDraws).toBe(2);

  const onReplay: ToolResult[] = [];
  const restoreOptions = {
    random: () => {
      retryDraws++;
      return 0;
    },
    agents: { gm: drawerAgent((roll) => onReplay.push(roll)) },
    durableRoll,
  };
  const restored = await restoreTable(checkpoint, restoreOptions);
  expect(await restored.step()).toBe("gm");
  expect(retryDraws).toBe(0);
  expect(operationCalls).toEqual([{ requestId, checkId }, { requestId, checkId }]);
  expect(onReplay).toHaveLength(1);
  expect(onReplay).toEqual(beforeCrash);
  expect(restored.inspect().pending).toEqual([]);
  expect(restored.inspect().rolls).toEqual(original.inspect().rolls);
  expect(restored.humanView().inbox.map(({ text }) => text)).toEqual([stakes, outcome]);
});

test.each([true, false])("TABLE-06: refusal after restore respects durable receipt existence (%s)", async (hasReceipt) => {
  const original = await open({
    system: "apocrypha",
    agents: { gm: drawerAgent(() => {}) },
  });
  const { requestId, checkId } = await acceptDrawerCheck(original);
  const checkpoint = original.inspect();
  expect(checkpoint.rolls).toEqual([]);
  expect(checkpoint.pending.map(({ id }) => id)).toEqual([requestId]);

  const operation = JSON.stringify([requestId, checkId]);
  const journal = new Map<string, number[]>();
  if (hasReceipt) journal.set(operation, [7, 7]);
  const durableRoll: DurableRoll = (work, check, produce) => {
    const key = JSON.stringify([work, check]);
    const values = journal.get(key) ?? produce();
    journal.set(key, [...values]);
    return Promise.resolve([...values]);
  };
  let draws = 0;
  const refusal = "This attempt cannot proceed.";
  const refusals: ToolResult[] = [];
  const rolls: ToolResult[] = [];
  const options = {
    durableRoll,
    random: () => {
      draws++;
      return 0;
    },
    agents: {
      async gm(activation: Parameters<Agent>[0]) {
        const { request } = activation;
        if (request?.intent.kind !== "check_response" || request.intent.choice !== "accept") return;
        const refusalResult = await activation.call({ name: "refuse", request: request.id, reason: refusal });
        refusals.push(refusalResult);
        if (refusalResult.ok) return;
        rolls.push(await activation.call({ name: "roll_check", id: request.intent.id }));
        await activation.call({ name: "adjudicate", request: request.id, observations: [{ to: "kael", text: outcome }] });
      },
    },
  };
  const restored = await restoreTable(checkpoint, options);
  expect(await restored.step()).toBe("gm");
  expect(refusals.map(({ ok }) => ok)).toEqual([!hasReceipt]);
  expect(draws).toBe(0);
  expect(restored.inspect().pending).toEqual([]);

  if (hasReceipt) {
    const expected = { check: checkId, dice: [{ label: "hope", value: 7 }, { label: "fear", value: 7 }] };
    expect(rolls.map((result) => result.ok ? result.roll : null)).toEqual([expected]);
    expect(restored.inspect().rolls).toEqual([expected]);
    expect(journal.get(operation)).toEqual([7, 7]);
    expect(restored.humanView().inbox.map(({ text }) => text)).toEqual([stakes, outcome]);
  } else {
    expect(rolls).toEqual([]);
    expect(restored.inspect().rolls).toEqual([]);
    expect(journal.size).toBe(0);
    expect(restored.humanView().inbox.map(({ text }) => text)).toEqual([stakes, refusal]);
  }
});
