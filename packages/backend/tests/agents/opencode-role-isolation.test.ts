import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  inheritedCanary, projectCanary, type traceRoleService, type traceWorkerCancellation,
} from "./opencode-role-fixture";

let trace: Awaited<ReturnType<typeof traceRoleService>>["roles"];
let cancellation: Awaited<ReturnType<typeof traceRoleService>>["cancellation"];

async function runRoleFixture(timeoutMs: number, ...args: string[]) {
  const root = await mkdtemp(join(tmpdir(), "aec-role-"));
  try {
    const cwd = join(root, "caller");
    const sibling = join(root, "sibling");
    const configHome = join(root, "config");
    const config = join(configHome, "opencode");
    const home = join(root, "home");
    const runtime = join(root, "runtime");
    await Promise.all([
      mkdir(cwd), mkdir(sibling), mkdir(home), mkdir(join(root, "cancellation")),
      mkdir(config, { recursive: true }),
      mkdir(runtime, { mode: 0o700 }),
    ]);
    await Promise.all([
      writeFile(join(config, "AGENTS.md"), inheritedCanary),
      writeFile(join(cwd, "AGENTS.md"), projectCanary),
      writeFile(join(sibling, "AGENTS.md"), projectCanary),
    ]);

    // The adapter and service see only the fixture's synthetic configuration.
    const worker = Bun.spawn([
      process.execPath,
      "--no-install",
      "--no-env-file",
      fileURLToPath(new URL("./opencode-role-fixture.ts", import.meta.url)),
      ...args,
    ], {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_RUNTIME_DIR: runtime,
        TMPDIR: root,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      worker.kill("SIGKILL");
    }, timeoutMs);
    try {
      const [code, stdout, stderr] = await Promise.all([
        worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
      ]);
      if (timedOut) throw new Error(`OpenCode fixture did not exit within ${timeoutMs}ms: ${stderr}`);
      if (code !== 0) throw new Error(`OpenCode fixture exited ${code}: ${stderr}`);
      return stdout;
    } finally {
      if (worker.exitCode === null && worker.signalCode === null && !timedOut) worker.kill("SIGKILL");
      await worker.exited;
      clearTimeout(timeout);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("OpenCode Table role isolation in a shared service", () => {
  beforeAll(async () => {
    const observed = JSON.parse(await runRoleFixture(55_000)) as Awaited<ReturnType<typeof traceRoleService>>;
    trace = observed.roles;
    cancellation = observed.cancellation;
  }, 60_000);

  test("the native Location plugin executes against the service's shared root sessions", () => {
    expect(trace.sharedHostCalls).toBe(trace.receipts.length);
    expect(trace.sharedRoots.toSorted((a, b) => a.sessionID.localeCompare(b.sessionID)))
      .toEqual(trace.receipts.map(({ sessionID }) => ({
        sessionID, roleLocation: true, isRoot: true,
      })).toSorted((a, b) => a.sessionID.localeCompare(b.sessionID)));
    expect(trace.plugins.map(({ id, ...plugin }) => ({ ...plugin, idType: typeof id }))).toEqual([{
      idType: "string", source: "local", activeServer: true, directorySource: true,
    }]);
    expect(trace.nativeDispatches).toEqual(trace.dispatches.map(({ sessionID, name, callID }) => ({
      sessionID, name, callID, recorded: true,
    })));
  });

  test("the sibling coding Location keeps its own instructions and tools after the adapter closes", () => {
    expect(trace.sibling.usedSameHost).toBe(true);
    expect(trace.sibling.localPlugins).toEqual([]);
    expect(trace.sibling.calls).toHaveLength(2);
    expect(trace.sibling.calls[1]).toEqual(trace.sibling.calls[0]);
    expect(trace.sibling.calls[1]).toMatchObject({
      codingHarness: true, inheritedInstructions: true, projectInstructions: true, roleContext: false,
    });
    expect(trace.sibling.calls[1].tools.length).toBeGreaterThan(0);
    expect(trace.sibling.calls[1].tools).not.toContain("ask_gm");
    expect(trace.sibling.calls[1].tools).not.toContain("yield_turn");
    expect(trace.sibling.calls[1].tools).not.toContain("answer_question");
  });

  test("captures real provider calls in fresh root sessions with addressed context only", () => {
    expect(trace.receipts).toHaveLength(6);
    expect(new Set(trace.receipts.map(({ sessionID }) => sessionID)).size).toBe(6);
    expect(trace.receipts.every(({ parentID }) => parentID == null)).toBe(true);

    const expected = [
      { required: ["miriamMemory", "miriamTurnOnly"], allowed: ["miriamMemory", "miriamTurnOnly", "question"] },
      { required: ["caldrisMemory"], allowed: ["caldrisMemory"] },
      { required: ["gmMemory", "question"], allowed: ["gmMemory", "question", "reply"] },
      { required: ["miriamMemory", "reply"], allowed: ["miriamMemory", "reply"] },
      { required: ["caldrisMemory"], allowed: ["caldrisMemory"] },
      { required: ["caldrisMemory"], allowed: ["caldrisMemory"] },
    ];
    expect(trace.observations.map(({ participantID }) => participantID))
      .toEqual(["miriam", "caldris", "gm", "miriam", "caldris", "caldris"]);
    for (const [index, { providerCalls }] of trace.observations.entries()) {
      expect(providerCalls).toHaveLength(1);
      for (const call of providerCalls) {
        expect(call.messageRoles).toEqual(["system", "user"]);
        expect(call.leakedDaemonIDs).toBe(false);
        expect(expected[index].required.filter((name) => !call.canaries.includes(name))).toEqual([]);
        expect(call.canaries.filter((name) => !expected[index].allowed.includes(name))).toEqual([]);
      }
    }
  });

  test("ever sends only the granted tools and the daemon's role instructions to the provider", () => {
    const violations = trace.observations.flatMap(({ participantID, providerCalls }, turn) => {
      const granted = participantID === "gm" ? ["answer_question"] : ["ask_gm", "yield_turn"];
      return providerCalls.flatMap((request, call) => {
        const differences = {
          missingTools: granted.filter((name) => !request.tools.includes(name)),
          unexpectedTools: request.tools.filter((name) => !granted.includes(name)),
          missingToolSchemas: !request.toolDefinitionsHaveSchemas,
          missingRoleInstructions: !request.ownRoleInstructions,
          foreignRoleInstructions: request.foreignRoleInstructions,
          inheritedInstructions: request.inheritedInstructions,
          codingHarness: request.codingHarness,
        };
        return Object.values(differences).some((value) => Array.isArray(value) ? value.length > 0 : value)
          ? [{ participantID, turn, call, ...differences }]
          : [];
      });
    });
    expect(violations).toEqual([]);
  });

  test("dispatch binds question, yield, and answer to their roots and denies ungranted or forged calls", () => {
    expect(trace.dispatches.map(({ name, activationID, adventureID, participantID, sessionID, callID }) => ({
      name, activationID, adventureID, participantID, sessionID, callID,
    }))).toEqual([
      {
        name: "ask_gm", activationID: "activation-1", adventureID: "adventure-fixture",
        participantID: "miriam", sessionID: trace.receipts[0].sessionID, callID: "call_fixture",
      },
      {
        name: "yield_turn", activationID: "activation-2", adventureID: "adventure-fixture",
        participantID: "caldris", sessionID: trace.receipts[1].sessionID, callID: "call_fixture",
      },
      {
        name: "answer_question", activationID: "activation-3", adventureID: "adventure-fixture",
        participantID: "gm", sessionID: trace.receipts[2].sessionID, callID: "call_fixture",
      },
    ]);
  });

  test("a consumed activation cannot dispatch again or reach the provider", () => {
    expect(trace.replayDenied).toBe(true);
    expect(trace.replayProviderCalls).toBe(0);
  });

  test("cancellation closes an in-flight provider body without dispatch and the next root is isolated", () => {
    expect(cancellation).toEqual({
      abortedWithReason: true,
      cancelledBody: true,
      providerAborted: true,
      providerCalls: 2,
      recoveryContextIsolated: true,
      recoveryOutcome: "dispatched",
      dispatched: [{ activationID: "after-cancel", participantID: "caldris", name: "yield_turn" }],
    });
  });
});

test("a provider that never finishes cancelling cannot wedge the shared OpenCode host", async () => {
  // The child emits the trace only after host.close() returns. The worker
  // watchdog also requires a normal process exit, not just a written trace.
  const observed = JSON.parse(await runRoleFixture(25_000, "stalled-cancellation")) as
    Awaited<ReturnType<typeof traceWorkerCancellation>>;
  expect(observed).toMatchObject({
    abortedWithReason: true,
    cancelledBody: true,
    providerCalls: 2,
    recoveryContextIsolated: true,
    recoveryOutcome: "dispatched",
    dispatched: [{ activationID: "after-cancel", participantID: "caldris", name: "yield_turn" }],
  });
}, 30_000);

test("native provider 503 retries once inside the same activation and completes without pausing", async () => {
  await runRoleFixture(35_000, "provider-503-once");
}, 40_000);

test("native provider 503 exhausts one retry, persists a safe distinct pause, then resumes the committed turn", async () => {
  await runRoleFixture(45_000, "provider-503-persistent");
}, 50_000);

test("a truncated native proposal is discarded before one fresh, metered generation commits", async () => {
  await runRoleFixture(35_000, "length-once");
}, 40_000);

test("two truncations charge both generations and pause without writing the partial narration", async () => {
  await runRoleFixture(35_000, "length-persistent");
}, 40_000);

test.each([
  ["has exactly exhausted", "length-budget-exact"],
  ["has only one token left in", "length-budget-tiny"],
] as const)("truncation pauses without another request when the Table %s its exchange budget", async (_description, mode) => {
  await runRoleFixture(35_000, mode);
}, 40_000);

test("cancelling a fresh generation after truncation cannot dispatch either attempt", async () => {
  const observed = JSON.parse(await runRoleFixture(25_000, "length-cancellation")) as
    Awaited<ReturnType<typeof traceWorkerCancellation>>;
  expect(observed).toMatchObject({
    abortedWithReason: true,
    cancelledBody: true,
    providerAborted: true,
    providerCalls: 3,
    tokens: [24],
    recoveryContextIsolated: true,
    recoveryOutcome: "dispatched",
    dispatched: [{ activationID: "after-cancel", participantID: "caldris", name: "yield_turn" }],
  });
}, 30_000);

test("an unfunded length retry checkpoints an authorized read and resumes without asking the model to read again", async () => {
  await runRoleFixture(35_000, "length-after-read");
}, 40_000);

test("a valid 6000-token proposal survives over 1 MiB of fragmented native SSE", async () => {
  await runRoleFixture(30_000, "fragmented-proposal");
}, 35_000);
