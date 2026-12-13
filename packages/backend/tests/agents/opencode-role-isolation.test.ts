import { beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inheritedCanary, projectCanary, type traceStageZero } from "./opencode-role-fixture";

let trace: Awaited<ReturnType<typeof traceStageZero>>["roles"];
let cancellation: Awaited<ReturnType<typeof traceStageZero>>["cancellation"];
let retainedWorkerRoots: string[];

describe("OpenCode Table role isolation (pinned stage 0 probe)", () => {
  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), "corvran-role-fixture-"));
    try {
      const cwd = join(root, "caller");
      const configHome = join(root, "config");
      const config = join(configHome, "opencode");
      const inherited = join(root, "inherited.md");
      await Promise.all([mkdir(cwd), mkdir(config, { recursive: true })]);
      await Promise.all([
        writeFile(inherited, inheritedCanary),
        writeFile(join(config, "opencode.json"), JSON.stringify({ instructions: [inherited] })),
        writeFile(join(cwd, "AGENTS.md"), projectCanary),
      ]);

      // Run the caller with synthetic global and project configuration instead
      // of the test runner's credentials or checkout.
      const worker = Bun.spawn([
        process.execPath,
        "--no-install",
        "--no-env-file",
        fileURLToPath(new URL("./opencode-role-fixture.ts", import.meta.url)),
      ], {
        cwd,
        env: {
          PATH: process.env.PATH,
          HOME: join(root, "home"),
          XDG_CONFIG_HOME: configHome,
          XDG_DATA_HOME: join(root, "data"),
          XDG_CACHE_HOME: join(root, "cache"),
          XDG_STATE_HOME: join(root, "state"),
          TMPDIR: root,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const timeout = setTimeout(() => worker.kill("SIGKILL"), 45_000);
      try {
        const [code, stdout, stderr] = await Promise.all([
          worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
        ]);
        if (code !== 0) throw new Error(`OpenCode fixture exited ${code}: ${stderr}`);
        const observed = JSON.parse(stdout) as Awaited<ReturnType<typeof traceStageZero>>;
        trace = observed.roles;
        cancellation = observed.cancellation;
        retainedWorkerRoots = (await readdir(root)).filter((entry) => entry.startsWith("corvran-role-"));
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 50_000);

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
    expect(trace.safeTransport).toBe(true);
    expect(retainedWorkerRoots).toEqual([]);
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
