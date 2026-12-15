import assert from "node:assert/strict";
import { lstat, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { OpenCode } from "@opencode/sdk";
import type { RoleActivation, RoleDispatch } from "../../src/agents/opencode";
import { openGame, type OpenGameOptions } from "../../src/game";
import { openStore } from "../../src/storage";

export const inheritedCanary = "fixture-global-instruction-d347";
export const projectCanary = "fixture-project-instruction-c207";
const roleInstructions = {
  miriam: "Play Miriam. Your table instruction is fixture-role-miriam.",
  caldris: "Play Caldris. Your table instruction is fixture-role-caldris.",
  gm: "Adjudicate the scene. Your table instruction is fixture-role-gm.",
};

const miriamMemory = "fixture-miriam-memory-0ab9";
const caldrisMemory = "fixture-caldris-memory-2eb3";
const gmMemory = "fixture-gm-memory-c10d";
const miriamTurnOnly = "fixture-miriam-turn-only-f234";
const question = "Which door did the courier use?";
const reply = "fixture-private-reply-bf09";
const requestID = "question-1";
const adventureID = "adventure-fixture";
const apiKey = "test-only";
const model = { providerID: "table-fixture", id: "fixture" };
const modelID = `${model.providerID}/${model.id}`;
const baseURL = "http://table-provider.invalid/v1";
const siblingCanary = "fixture-sibling-coding-task-88ec";
const codingHarness = "You are an AI agent running in OpenCode";

type Activation = RoleActivation<keyof typeof roleInstructions>;
type Dispatch = RoleDispatch<Activation["participantID"]>;
type ToolName = Activation["grants"][number];
type ProviderFetch = NonNullable<OpenCode.CreateOptions["fetch"]>;
type RouteProvider = (fetch: ProviderFetch) => void;
type ProviderRequest = {
  model: string;
  max_tokens?: number;
  max_completion_tokens?: number;
  messages: readonly { role: string; content: unknown }[];
  tools?: readonly { function: { name: string; parameters?: unknown } }[];
};
type ScriptedCall = { name: ToolName; input: Record<string, string> };

function completion(
  call?: ScriptedCall,
  finish: "tool_calls" | "stop" | "length" = call ? "tool_calls" : "stop",
  { input = 20, output = 4 } = {},
) {
  const delta = call
    ? {
      role: "assistant",
      tool_calls: [{
        index: 0,
        id: "call_fixture", // Deliberately reused across independent root sessions.
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.input) },
      }],
    }
    : { role: "assistant", content: "Turn complete." };
  const envelope = { id: "fixture", object: "chat.completion.chunk", created: 0, model: model.id };
  const frames = [
    { ...envelope, choices: [{ index: 0, delta, finish_reason: null }] },
    {
      ...envelope,
      choices: [{ index: 0, delta: {}, finish_reason: finish }],
      usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
    },
  ];
  return new Response(
    `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function assertCompletionRequest(request: Request) {
  // Fail closed on all unexpected traffic. Nothing is forwarded to the network.
  if (request.url !== `${baseURL}/chat/completions` || request.method !== "POST") {
    throw new Error("Unexpected fixture provider request");
  }
}

async function startHost(fetch: ProviderFetch, limit = { context: 8192, output: 512 }) {
  const { OpenCode } = await import("@opencode/sdk");
  return OpenCode.create({
    database: { path: join(process.env.TMPDIR ?? ".", "shared-opencode.sqlite") },
    config: {
      claude: false,
      content: JSON.stringify({
        model: modelID,
        enabled_providers: [model.providerID],
        compaction: { auto: false, background: false },
        provider: {
          [model.providerID]: {
            npm: "@ai-sdk/openai-compatible",
            name: "Fixture",
            options: { baseURL, apiKey },
          models: { [model.id]: { name: "Fixture", tool_call: true, limit } },
          },
        },
      }),
    },
    instructions: { claude: false },
    models: { fetch: false, snapshot: false },
    fs: { filewatcher: false, fff: false },
    fetch,
    // No SDK plugins. The adapter has to install a native plugin in its Location.
  });
}

async function openRoleAdapter(
  client: OpenCode.Interface,
  directory: string,
  dispatch: (call: Dispatch) => string,
  limits?: { contextTokens: number; outputTokens: number },
) {
  const { openOpenCode } = await import("../../src/agents/opencode");
  return openOpenCode<Activation["participantID"]>({
    service: { client, location: { directory } },
    model: modelID,
    ...limits,
  }, dispatch);
}

function toolNames({ tools }: ProviderRequest) {
  return (tools ?? []).map(({ function: tool }) => tool.name).sort();
}

async function runSibling(client: OpenCode.Interface, directory: string) {
  const signal = AbortSignal.timeout(8_000);
  const session = await client.sessions.create({ location: { directory }, model, title: "Sibling coding session" }, { signal });
  await client.sessions.prompt({ sessionID: session.id, text: siblingCanary }, { signal });
  await client.experimental.session.wait({ sessionID: session.id }, { signal });
  return client.sessions.get({ sessionID: session.id }, { signal });
}

async function nonBuiltinPlugins(client: OpenCode.Interface, directory: string) {
  const { data } = await client.plugin.list({ location: { directory } }, { signal: AbortSignal.timeout(8_000) });
  const configured = data.filter(({ source }) => source.type !== "builtin");
  return Promise.all(configured.map(async ({ id, source, state, features }) => ({
    id,
    source: source.type,
    activeServer: state.status === "active" && features.server === true,
    directorySource: source.type === "local" && state.status === "active" && (await stat(source.path)).isDirectory(),
  })));
}

const grants = {
  miriam: ["ask_gm", "yield_turn"],
  caldris: ["ask_gm", "yield_turn"],
  gm: ["answer_question"],
} as const;

function activation(
  activationID: string,
  participantID: Activation["participantID"],
  context: string,
  signal = AbortSignal.timeout(8_000),
): Activation {
  return {
    activationID,
    adventureID,
    participantID,
    instructions: roleInstructions[participantID],
    context,
    grants: grants[participantID],
    signal,
  };
}

async function traceRoles(host: OpenCode.Interface, route: RouteProvider) {
  const turns = [
    { participantID: "miriam", context: `${miriamMemory}\n${miriamTurnOnly}`, call: {
      name: "ask_gm", input: { question },
    } },
    { participantID: "caldris", context: caldrisMemory, call: { name: "yield_turn", input: {} } },
    { participantID: "gm", context: gmMemory, call: {
      name: "answer_question", input: { requestID, reply },
    } },
    { participantID: "miriam", context: miriamMemory, call: undefined },
    { participantID: "caldris", context: caldrisMemory, call: {
      name: "answer_question", input: { requestID, reply: "not-authorized" },
    } },
    { participantID: "caldris", context: caldrisMemory, call: {
      name: "ask_gm", input: { question: "Can I follow?", participantID: "miriam" },
    } },
  ] as const satisfies readonly {
    participantID: Activation["participantID"];
    context: string;
    call: ScriptedCall | undefined;
  }[];
  const dispatches: Dispatch[] = [];
  const requests: ProviderRequest[][] = turns.map(() => []);
  let sharedHostCalls = 0;
  const siblingRequests: ProviderRequest[] = [];
  let mailbox: string | undefined;
  let pending: string | undefined;
  let turnIndex = 0;
  let replayProviderCalls = 0;
  route(async (input, init) => {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    const body = await request.json() as ProviderRequest;
    if (JSON.stringify(body.messages).includes(siblingCanary)) {
      siblingRequests.push(body);
      return completion();
    }
    sharedHostCalls++;
    const turn = turns[turnIndex];
    if (!turn) {
      replayProviderCalls++;
      return completion();
    }
    requests[turnIndex].push(body);
    return completion(requests[turnIndex].length === 1 ? turn.call : undefined);
  });
  const directory = process.cwd();
  const siblingDirectory = join(directory, "..", "sibling");
  const siblingBefore = await runSibling(host, siblingDirectory);
  const adapter = await openRoleAdapter(host, directory, (call) => {
    dispatches.push(call);
    const { input } = call;
    if (call.name === "ask_gm" && call.participantID === "miriam" &&
      input && typeof input === "object" && "question" in input && typeof input.question === "string") {
      pending = input.question;
      return "Question queued.";
    }
    if (call.name === "answer_question" && call.participantID === "gm" && pending &&
      input && typeof input === "object" && "requestID" in input && input.requestID === requestID &&
      "reply" in input && typeof input.reply === "string") {
      mailbox = input.reply;
      return "Reply queued.";
    }
    return "Turn yielded.";
  });

  const receipts: Awaited<ReturnType<typeof adapter.activate>>[] = [];
  let replayDenied = false;
  let plugins: Awaited<ReturnType<typeof nonBuiltinPlugins>>;
  try {
    for (const { participantID, context } of turns) {
      const delivered = participantID === "gm" ? pending : turnIndex === 3 ? mailbox : undefined;
      receipts.push(await adapter.activate(activation(
        `activation-${turnIndex + 1}`, participantID, delivered ? `${context}\n${delivered}` : context,
      )));
      turnIndex++;
    }
    // Reusing a consumed activation may not execute again, even with a different participant.
    try {
      await adapter.activate(activation("activation-1", "caldris", caldrisMemory));
    } catch {
      replayDenied = true;
    }
    plugins = await nonBuiltinPlugins(host, directory);
  } finally {
    await adapter.close();
  }
  const siblingAfter = await runSibling(host, siblingDirectory);
  const siblingPlugins = await nonBuiltinPlugins(host, siblingDirectory);
  const signal = AbortSignal.timeout(8_000);
  const { data: sharedSessions } = await host.sessions.list(undefined, { signal });
  const sharedRoots = sharedSessions
    .filter(({ id }) => receipts.some(({ sessionID }) => id === sessionID))
    .map(({ id, location, parentID }) => ({
      sessionID: id, roleLocation: location.directory === directory, isRoot: parentID == null,
    }));
  const nativeDispatches = await Promise.all(dispatches.filter(({ sessionID }) =>
    sharedRoots.some((root) => root.sessionID === sessionID),
  ).map(async ({ sessionID, name, callID }) => {
    const { data } = await host.message.list({ sessionID, type: "assistant" }, { signal });
    const recorded = data.some((message) => message.type === "assistant" && message.content.some(
      (part) => part.type === "tool" && part.name === name && part.id === callID,
    ));
    return { sessionID, name, callID, recorded };
  }));

  // Report shapes and presence flags only rather than dumping provider prompts.
  const privateCanaries = { miriamMemory, caldrisMemory, gmMemory, miriamTurnOnly, reply, question };
  return {
    receipts,
    dispatches,
    replayDenied,
    replayProviderCalls,
    sharedRoots,
    sharedHostCalls,
    nativeDispatches,
    plugins,
    sibling: {
      usedSameHost: [siblingBefore, siblingAfter].every(({ id, location, outcome }) =>
        outcome === "succeeded" && location.directory === siblingDirectory
          && sharedSessions.some((session) => session.id === id)),
      localPlugins: siblingPlugins,
      calls: siblingRequests.map((request) => {
        const text = JSON.stringify(request.messages);
        return {
          tools: toolNames(request),
          codingHarness: text.includes(codingHarness),
          inheritedInstructions: text.includes(inheritedCanary),
          projectInstructions: text.includes(projectCanary),
          roleContext: Object.values({ ...privateCanaries, ...roleInstructions }).some((value) => text.includes(value)),
        };
      }),
    },
    observations: requests.map((calls, i) => ({
      participantID: turns[i].participantID,
      providerCalls: calls.map((request) => {
        const { messages, tools } = request;
        const text = JSON.stringify(messages);
        const system = JSON.stringify(messages.filter(({ role }) => role === "system"));
        return {
          messageRoles: messages.map(({ role }) => role),
          ownRoleInstructions: system.includes(roleInstructions[turns[i].participantID]),
          foreignRoleInstructions: Object.entries(roleInstructions)
            .filter(([role, instructions]) => role !== turns[i].participantID && text.includes(instructions))
            .map(([role]) => role),
          inheritedInstructions: text.includes(inheritedCanary) || text.includes(projectCanary),
          codingHarness: system.includes(codingHarness),
          leakedDaemonIDs: [adventureID, ...turns.map((_, i) => `activation-${i + 1}`),
            ...receipts.map(({ sessionID }) => sessionID)].some((id) => text.includes(id)),
          tools: toolNames(request),
          toolDefinitionsHaveSchemas: Boolean(tools?.length) && tools?.every(({ function: tool }) =>
            typeof tool.parameters === "object" && tool.parameters !== null,
          ),
          canaries: Object.entries(privateCanaries)
            .filter(([, value]) => text.includes(value))
            .map(([key]) => key),
        };
      }),
    })),
  };
}

async function within<T>(phase: string, operation: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${phase} did not finish within ${ms}ms`)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function firstToken(host: OpenCode.Interface, signal: AbortSignal) {
  for await (const event of host.events.subscribe({ types: ["session.step.first-token"], signal })) {
    if (event.type === "session.step.first-token") return;
  }
  throw new Error("OpenCode did not consume the stalled provider stream");
}

async function traceCancellation(
  host: OpenCode.Interface, route: RouteProvider, mode: "first" | "stalled" | "length-retry" = "first",
) {
  const stallsOnCancel = mode === "stalled";
  const stalledCall = mode === "length-retry" ? 2 : 1;
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("Fixture paused mid-completion");
  let cancelledBody = false;
  let providerCalls = 0;
  let providerSignal: AbortSignal | undefined;
  let recoveryContextIsolated = false;
  const dispatches: Dispatch[] = [];
  const tokens: number[] = [];
  const upstreamCancel = new Promise<void>(() => {});
  async function respond(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    const body = await request.text();
    providerCalls++;
    if (providerCalls < stalledCall) {
      return completion({ name: "ask_gm", input: { question } }, "length");
    }
    if (providerCalls > stalledCall) {
      recoveryContextIsolated = body.includes(caldrisMemory) && !body.includes(miriamMemory);
      return completion({ name: "yield_turn", input: {} });
    }
    providerSignal = request.signal;
    // Stall after one valid SSE frame. The daemon must cancel the body, not
    // wait for end-of-stream or dispatch anything from a partial completion.
    return new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode(
          `data: ${JSON.stringify({
            id: "fixture", object: "chat.completion.chunk", created: 0, model: model.id,
            choices: [{ index: 0, delta: { role: "assistant", content: "Partial." }, finish_reason: null }],
          })}\n\n`,
        ));
      },
      pull() { entered.resolve(); },
      cancel() {
        cancelledBody = true;
        if (stallsOnCancel) return upstreamCancel;
      },
    }), { headers: { "content-type": "text/event-stream" } });
  }
  route(respond);
  const adapter = await openRoleAdapter(host, join(process.cwd(), "..", "cancellation"), (call) => {
    dispatches.push(call);
    return "Turn yielded.";
  });
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    // A source pull can happen before the Location plugin receives the HTTP
    // response. Wait for OpenCode to process the first token in the stalled case.
    const streaming = stallsOnCancel ? firstToken(host, signal) : entered.promise;
    const result = adapter.activate({
      ...activation("cancelled", "miriam", miriamMemory, signal),
      reportTokens(used) {
        tokens.push(used);
        return true;
      },
    })
      .then(() => false, (error: unknown) => error === reason);
    await Promise.race([
      streaming,
      result.then(() => { throw new Error("Activation settled before the provider body stalled"); }),
    ]);
    controller.abort(reason);
    // The caller's RPC cleanup fallback is 3 seconds. Require prompt cancellation
    // rather than accepting a return only after that fallback expires.
    const abortedWithReason = stallsOnCancel ? await within("Role cancellation", result, 2_500) : await result;
    const recovery = await within(
      "Recovery activation", adapter.activate(activation("after-cancel", "caldris", caldrisMemory)), 8_500,
    );
    return {
      abortedWithReason,
      cancelledBody,
      providerAborted: providerSignal?.aborted ?? false,
      providerCalls,
      recoveryContextIsolated,
      recoveryOutcome: recovery.outcome,
      dispatched: dispatches.map(({ activationID, participantID, name }) => ({ activationID, participantID, name })),
      ...(mode === "length-retry" && { tokens }),
    };
  } finally {
    await within("Role adapter close", adapter.close(), 4_000);
  }
}

async function startFixture(limit?: { context: number; output: number }) {
  // SDK 2.5.1 also looks in /etc/opencode. Do not load a real machine policy
  // or its plugins in this fixture even if the process has private XDG roots.
  if (process.platform !== "linux" || await lstat("/etc/opencode").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  })) throw new Error("Cannot isolate fixture from machine-wide OpenCode configuration");
  let provider: ProviderFetch = () => Promise.reject(new Error("Fixture provider not configured"));
  const route: RouteProvider = (fetch) => { provider = fetch; };
  const host = await startHost((input, init) => provider(input, init), limit);
  return { host, route };
}

export async function traceRoleService() {
  const { host, route } = await startFixture();
  await using sharedHost = host;
  return { roles: await traceRoles(sharedHost, route), cancellation: await traceCancellation(sharedHost, route) };
}

export async function traceWorkerCancellation(mode: "stalled" | "length-retry") {
  const { host, route } = await startFixture();
  let cancellation: Awaited<ReturnType<typeof traceCancellation>>;
  try {
    cancellation = await traceCancellation(host, route, mode);
  } finally {
    await within("Shared OpenCode host close", host.close(), 4_000);
  }
  return cancellation;
}

const providerMessage = "Your ChatGPT account is temporarily unavailable. Try again later.";
const providerDetail = "fixture-private-provider-diagnostic";
const observation = "The blue door is unlocked.";
const account = "The latch turns, and the blue door swings open.";
const changedWorld = "The blue door has been unlocked.";

function assertNoProviderDetail(projection: unknown) {
  const wire = JSON.stringify(projection);
  assert.doesNotMatch(wire, /account is temporarily unavailable|provider\.internal|subscription_sharing_user_unavailable/i);
  assert.ok(!wire.includes(providerDetail), "The player feed leaked the private provider response");
}

async function playerHistory(game: Awaited<ReturnType<typeof openGame>>) {
  const snapshot = await game.player.snapshot();
  assertNoProviderDetail(snapshot);
  const events = [];
  for await (const event of game.player.events(0, AbortSignal.timeout(2_000))) {
    assertNoProviderDetail(event);
    events.push(event);
    if (event.cursor === snapshot.cursor) return { snapshot, events };
  }
  assert.fail("Replay did not reach the durable snapshot cursor");
}

async function gameFixture(
  host: OpenCode.Interface, name: string, limits?: { contextTokens: number; outputTokens: number }, tokenBudget?: number,
) {
  const directory = process.cwd();
  const adventure = join(directory, "..", name);
  await mkdir(adventure);
  type ActivationEvent = Parameters<NonNullable<OpenGameOptions["onActivation"]>>[0];
  const activations: ActivationEvent[] = [];
  const options = {
    adventureID: name,
    provider: { service: { client: host, location: { directory } }, model: modelID, ...limits },
    system: "freeform",
    tokenBudget,
    onActivation: (event: ActivationEvent) => activations.push(event),
    participants: [
      { id: "gm", name: "GM", role: "gm", controller: "agent" },
      { id: "player", name: "Player", role: "character", controller: "human" },
      { id: "narrator", name: "Narrator", role: "narrator", controller: "agent" },
    ],
  } satisfies Omit<OpenGameOptions, "store">;

  async function withGame<T>(play: (game: Awaited<ReturnType<typeof openGame>>) => Promise<T>) {
    const opened = await openStore(adventure);
    assert.ok(opened.status === "ready", `Expected a writable fixture store, got ${opened.status}`);
    try {
      const game = await openGame({ ...options, store: opened.store });
      try {
        return await play(game);
      } finally {
        await game.close();
      }
    } finally {
      opened.store.close();
    }
  }

  return { activations, directory, withGame };
}

async function exerciseNativeProvider503(failures: 1 | 2) {
  const { host, route } = await startFixture();
  await using sharedHost = host;
  const { directory, withGame } = await gameFixture(sharedHost, "native-provider-retry");
  const providerCalls: string[][] = [];
  let requestID: string | undefined;
  let narratorCalls = 0;
  let recovered = false;
  route(async (input, init) => {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    const body = await request.json() as ProviderRequest;
    const tools = toolNames(body);
    providerCalls.push(tools);
    if (tools.includes("gm_turn")) {
      assert.ok(requestID);
      return completion({ name: "gm_turn", input: { calls: JSON.stringify([
        { name: "adjudicate", request: requestID, world: changedWorld, observations: [{ to: "player", text: observation }] },
        { name: "handoff" },
      ]) } });
    }
    assert.deepEqual(tools, ["ask_gm", "narrate"]);
    assert.ok(JSON.stringify(body.messages).includes(observation), "Retry must use the GM's committed observation");
    narratorCalls++;
    if (narratorCalls <= failures || (failures === 2 && !recovered)) {
      // Only the transport is synthetic. OpenCode classifies this response and
      // writes the native idle error that the Location plugin must handle.
      return Response.json({
        error: { code: "subscription_sharing_user_unavailable", message: providerMessage, detail: providerDetail },
      }, { status: 503 });
    }
    return completion({ name: "narrate", input: { text: account } });
  });

  async function assertCompleted(game: Awaited<ReturnType<typeof openGame>>, calls: number, pauses: number) {
    assert.equal(await game.table.step(), null);
    const { snapshot, events } = await playerHistory(game);
    assert.equal(snapshot.floor, "human");
    assert.equal(snapshot.pauseReason, undefined);
    assert.equal(game.table.inspect().world, changedWorld);
    assert.deepEqual(snapshot.transcript.map(({ text }) => text), [account]);
    assert.deepEqual(events.flatMap((event) => event.kind === "delivery" ? [event.delivery.text] : []), [account]);
    assert.equal(events.filter((event) => event.kind === "state" && event.state.floor === "paused").length, pauses);
    assert.deepEqual(providerCalls, [["gm_turn"], ...Array.from({ length: calls }, () => ["ask_gm", "narrate"])]);
  }

  const paused = await withGame(async (game) => {
    const { sceneRevision } = await game.player.snapshot();
    const receipt = await game.table.submit({
      key: "open-door", expectedRevision: sceneRevision, intent: { kind: "perform_action", text: "I try the blue door." },
    });
    assert.ok(receipt.ok && receipt.id);
    requestID = receipt.id;
    assert.equal(await game.table.step(), "gm");
    const completedGM = game.table.inspect();
    assert.equal(completedGM.world, changedWorld);
    assert.deepEqual(completedGM.pending, []);
    assert.deepEqual(completedGM.narration?.observations.map(({ text }) => text), [observation]);

    assert.equal(await game.table.step(), "narrator");
    assert.equal(narratorCalls, 2, "The original Narrator activation may send exactly one retry");
    const { data: sessions } = await sharedHost.sessions.list();
    const roots = sessions.filter(({ location, parentID }) => location.directory === directory && parentID == null);
    assert.equal(roots.length, 2, "Automatic retry must stay inside the original native root");
    if (failures === 1) {
      await assertCompleted(game, 2, 0);
      return;
    }

    const failed = roots.find(({ outcome }) => outcome === "failed");
    assert.ok(failed, "The real SDK must record a failed root");
    const { data } = await sharedHost.message.list({ sessionID: failed.id, type: "idle" });
    const idle = data.find((message) => message.type === "idle" && message.outcome === "failed");
    assert.ok(idle?.type === "idle" && idle.error);
    assert.equal(idle.error.type, "provider.internal");
    assert.equal(idle.error.status, 503);
    assert.equal(idle.error.message, providerMessage);
    assert.ok(idle.error.response?.body.includes(providerDetail));

    const history = await playerHistory(game);
    assert.equal(history.snapshot.floor, "paused");
    assert.equal(history.snapshot.pending, true);
    assert.match(history.snapshot.pauseReason ?? "", /provider.*temporar|temporar.*provider/i);
    assert.notEqual(history.snapshot.pauseReason, "The Table could not finish the turn. Resume to retry.");
    assert.deepEqual(history.snapshot.transcript, []);
    assert.equal(game.table.inspect().world, changedWorld);
    assert.deepEqual(game.table.inspect().narration, completedGM.narration);
    assert.equal(await game.table.step(), null, "An exhausted retry must wait for the player");
    assert.equal(narratorCalls, 2);
    return history;
  });

  if (paused) {
    await withGame(async (game) => {
      const history = await playerHistory(game);
      assert.deepEqual(history, paused, "The pause and its replay must survive reopening the store");
      const pausedEvents = history.events.filter((event) => event.kind === "state" && event.state.floor === "paused");
      assert.equal(pausedEvents.length, 1);
      const [event] = pausedEvents;
      assert.ok(event.kind === "state");
      assert.equal(event.state.pauseReason, history.snapshot.pauseReason);
      recovered = true;
      await game.table.resume();
      assert.equal(await game.table.step(), "narrator");
      await assertCompleted(game, 3, 1);
    });
  }
}

type LengthScenario = "length-once" | "length-persistent" | "length-budget-exact" | "length-budget-tiny";

async function exerciseNativeLength(scenario: LengthScenario) {
  const { host, route } = await startFixture();
  await using sharedHost = host;
  const remaining = scenario === "length-budget-exact" ? 0 : scenario === "length-budget-tiny" ? 1 : undefined;
  const retryDenied = remaining !== undefined;
  const contextTokens = 8_192;
  const outputTokens = 512;
  const tokenBudget = retryDenied ? contextTokens : undefined;
  const { activations, directory, withGame } = await gameFixture(
    sharedHost, "native-length-retry", { contextTokens, outputTokens }, tokenBudget,
  );
  const requests: ProviderRequest[] = [];
  const discardedAccount = "The courier falls into the well. Discard this incomplete account.";
  const gmUsage = { input: 20, output: 4 };
  const gmTokens = gmUsage.input + gmUsage.output;
  // Together these exceed a single call's context cap, but each fits on its
  // own. In the tight cases the truncated Narrator uses all but 0 or 1 token
  // of the exchange; Table accepts the charge, but another request cannot fit.
  const firstUsage = {
    input: remaining === undefined ? 4_000 : contextTokens - gmTokens - outputTokens - remaining,
    output: outputTokens,
  };
  const secondUsage = { input: 4_100, output: 9 };
  const firstTokens = firstUsage.input + firstUsage.output;
  const totalUsage = firstTokens + (retryDenied ? 0 : secondUsage.input + secondUsage.output);
  let requestID: string | undefined;
  let gmCalls = 0;
  let resumed = false;
  route(async (input, init) => {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    const body = await request.json() as ProviderRequest;
    if (toolNames(body).includes("gm_turn")) {
      gmCalls++;
      assert.ok(requestID);
      return completion({ name: "gm_turn", input: { calls: JSON.stringify([
        { name: "adjudicate", request: requestID, world: changedWorld, observations: [{ to: "player", text: observation }] },
        { name: "handoff" },
      ]) } }, "tool_calls", gmUsage);
    }
    requests.push(body);
    assert.deepEqual(toolNames(body), ["ask_gm", "narrate"]);
    const text = JSON.stringify(body.messages);
    assert.ok(text.includes(observation));
    assert.ok(!text.includes(discardedAccount), "A retry must not see the discarded assistant response");
    assert.deepEqual(body.messages.map(({ role }) => role), ["system", "user"]);
    if (requests.length === 1 || (scenario === "length-persistent" && !resumed)) {
      // Even syntactically complete tool arguments cannot be committed when
      // the provider declares truncation. Reuse the call ID on the fresh root.
      return completion({ name: "narrate", input: { text: discardedAccount } }, "length",
        requests.length === 1 ? firstUsage : secondUsage);
    }
    return completion({ name: "narrate", input: { text: account } }, "tool_calls", secondUsage);
  });

  async function assertDelivery(game: Awaited<ReturnType<typeof openGame>>, pauses: number) {
    assert.equal(await game.table.step(), null);
    const { snapshot, events } = await playerHistory(game);
    assert.equal(snapshot.floor, "human");
    assert.equal(snapshot.pauseReason, undefined);
    assert.equal(game.table.inspect().world, changedWorld);
    assert.deepEqual(snapshot.transcript.map(({ text }) => text), [account]);
    assert.deepEqual(events.flatMap((event) => event.kind === "delivery" ? [event.delivery.text] : []), [account]);
    assert.equal(events.filter((event) => event.kind === "state" && event.state.floor === "paused").length, pauses);
    assert.equal(gmCalls, 1, "Narrator recovery must not replay the committed GM turn");
    return { snapshot, events };
  }

  const beforeReopen = await withGame(async (game) => {
    const receipt = await game.table.submit({
      key: "length-recovery", expectedRevision: (await game.player.snapshot()).sceneRevision,
      intent: { kind: "perform_action", text: "I try the blue door." },
    });
    assert.ok(receipt.ok && receipt.id);
    requestID = receipt.id;
    assert.equal(await game.table.step(), "gm");
    const committedGM = game.table.inspect();
    assert.equal(committedGM.world, changedWorld);
    assert.ok(committedGM.narration);
    assert.equal(await game.table.step(), "narrator");
    assert.equal(requests.length, retryDenied ? 1 : 2, retryDenied
      ? "A fresh request must not reach the provider if it cannot fit in the remaining exchange budget"
      : "The Narrator activation may send exactly one fresh generation");
    if (!retryDenied) {
      assert.deepEqual(requests[1].tools, requests[0].tools);
      assert.equal(requests[1].model, requests[0].model);
      const originalInstructions = requests[0].messages[0].content;
      const retryInstructions = requests[1].messages[0].content;
      assert.ok(typeof originalInstructions === "string" && typeof retryInstructions === "string");
      assert.ok(retryInstructions.includes(originalInstructions), "The role's original instructions must still apply");
      assert.notEqual(retryInstructions, originalInstructions, "The retry should guide the role to fit its output");
      assert.deepEqual(requests[1].messages[1], requests[0].messages[1]);
      const { data: sessions } = await sharedHost.sessions.list();
      assert.equal(sessions.filter(({ location, parentID }) => location.directory === directory && parentID == null).length, 3);
    }
    const narrationActivations = activations.filter(({ actor }) => actor === "narrator");
    assert.deepEqual(narrationActivations.map(({ outcome, tokens }) => ({ outcome, tokens })), [{
      outcome: scenario === "length-once" ? "committed" : "paused", tokens: totalUsage,
    }]);
    if (scenario === "length-once") return assertDelivery(game, 0);

    const history = await playerHistory(game);
    assert.equal(history.snapshot.floor, "paused");
    assert.equal(history.snapshot.pending, true);
    assert.ok(history.snapshot.pauseReason);
    assert.deepEqual(history.snapshot.transcript, []);
    assert.deepEqual(history.events.filter(({ kind }) => kind === "delivery"), []);
    assert.ok(!JSON.stringify(history).includes(discardedAccount));
    const paused = game.table.inspect();
    assert.equal(paused.world, committedGM.world);
    assert.deepEqual(paused.narration, committedGM.narration);
    assert.equal(paused.budget.calls, committedGM.budget.calls, "Incomplete proposals must not call Table tools");
    if (remaining !== undefined) assert.equal(paused.budget.tokens, contextTokens - remaining);
    assert.equal(await game.table.step(), null);
    assert.equal(requests.length, retryDenied ? 1 : 2, "A paused turn must wait for the user to resume");
    return history;
  });

  await withGame(async (game) => {
    assert.deepEqual(await playerHistory(game), beforeReopen);
    if (scenario === "length-once") {
      assert.equal(await game.table.step(), null);
      assert.equal(requests.length, 2, "A reopened game must not replay committed narration");
      return;
    }
    resumed = true;
    await game.table.resume();
    assert.equal(await game.table.step(), "narrator");
    await assertDelivery(game, 1);
    assert.equal(requests.length, retryDenied ? 2 : 3);
  });
}

async function exerciseLengthAfterRead() {
  const { host, route } = await startFixture();
  await using sharedHost = host;
  const tokenBudget = 8_192;
  const outputTokens = 512;
  const { activations, withGame } = await gameFixture(
    sharedHost, "native-length-after-read", { contextTokens: tokenBudget, outputTokens }, tokenBudget,
  );
  const discardedWorld = "The first proposal must not change this scene.";
  let requestID: string | undefined;
  let gmRequests = 0;
  let resumed = false;
  const read = { name: "read_world" };
  route(async (input, init) => {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    const body = await request.json() as ProviderRequest;
    if (toolNames(body).includes("narrate")) return completion({ name: "narrate", input: { text: account } });
    assert.deepEqual(toolNames(body), ["gm_turn"]);
    assert.ok(requestID);
    gmRequests++;
    const context = body.messages.find(({ role }) => role === "user")?.content;
    assert.ok(typeof context === "string");
    const { results } = JSON.parse(context);
    const batch = (calls: object[]): ScriptedCall => ({ name: "gm_turn", input: { calls: JSON.stringify(calls) } });
    if (gmRequests === 1) {
      assert.deepEqual(results, []);
      return completion(batch([read]));
    }
    assert.deepEqual(results, [{ call: read, result: { ok: true, text: "" } }],
      "The first provider request after resume must already have the checkpointed read result");
    if (!resumed) {
      return completion(batch([
        { name: "adjudicate", request: requestID, world: discardedWorld, observations: [{ to: "player", text: discardedWorld }] },
        { name: "handoff" },
      ]), "length", { input: tokenBudget - 24 - outputTokens, output: outputTokens });
    }
    return completion(batch([
      { name: "adjudicate", request: requestID, world: changedWorld, observations: [{ to: "player", text: observation }] },
      { name: "handoff" },
    ]));
  });

  const paused = await withGame(async (game) => {
    const receipt = await game.table.submit({
      key: "length-after-read", expectedRevision: (await game.player.snapshot()).sceneRevision,
      intent: { kind: "perform_action", text: "I try the blue door." },
    });
    assert.ok(receipt.ok && receipt.id);
    requestID = receipt.id;
    assert.equal(await game.table.step(), "gm");
    assert.equal(gmRequests, 2);
    assert.equal(await game.table.step(), null);
    assert.equal(game.table.inspect().world, "");
    assert.equal(game.table.inspect().narration, undefined);
    const history = await playerHistory(game);
    assert.equal(history.snapshot.floor, "paused");
    assert.deepEqual(history.snapshot.transcript, []);
    assert.ok(!JSON.stringify(history).includes(discardedWorld));
    return history;
  });

  await withGame(async (game) => {
    assert.deepEqual(await playerHistory(game), paused);
    resumed = true;
    await game.table.resume();
    assert.equal(await game.table.step(), "gm");
    assert.equal(gmRequests, 3, "Resume must not regenerate the already completed read");
    assert.equal(game.table.inspect().world, changedWorld);
    assert.equal(await game.table.step(), "narrator");
    const history = await playerHistory(game);
    assert.deepEqual(history.snapshot.transcript.map(({ text }) => text), [account]);
    assert.ok(!JSON.stringify(history).includes(discardedWorld));
    assert.deepEqual(activations.filter(({ actor }) => actor === "gm").map(({ outcome, calls, tokens }) => ({ outcome, calls, tokens })), [
      { outcome: "paused", calls: 1, tokens: tokenBudget },
      { outcome: "committed", calls: 2, tokens: 24 },
    ]);
  });
}

async function exerciseFragmentedNativeProposal() {
  const contextTokens = 32_768;
  const outputTokens = 6_144;
  const { host, route } = await startFixture({ context: contextTokens, output: outputTokens });
  await using sharedHost = host;
  const deltas = 6_000;
  const phrase = " corridor";
  const longQuestion = `Where does this lead?${phrase.repeat(deltas)}?`;
  const envelope = { id: "fixture", object: "chat.completion.chunk", created: 0, model: model.id };
  const frame = (delta: object) =>
    `data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`;
  const continued = (args: string) => frame({
    tool_calls: [{ index: 0, function: { arguments: args } }],
  });
  const stream = frame({
    role: "assistant",
    tool_calls: [{
      index: 0, id: "call_fixture", type: "function",
      function: { name: "ask_gm", arguments: '{"question":"Where does this lead?' },
    }],
  }) + continued(phrase).repeat(deltas) + continued('?"}')
    + `data: ${JSON.stringify({
      ...envelope, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 20, completion_tokens: deltas, total_tokens: deltas + 20 },
    })}\n\ndata: [DONE]\n\n`;
  const bytes = new TextEncoder().encode(stream);
  assert.ok(bytes.byteLength > 1024 * 1024, "SSE framing must cross the old transport ceiling");
  assert.ok(Buffer.byteLength(longQuestion) < 64 * 1024, "The payload itself should be small");

  let requests = 0;
  route(async (input, init) => {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    requests++;
    const body = await request.json() as ProviderRequest;
    const allowance = body.max_tokens ?? body.max_completion_tokens;
    assert.equal(allowance, outputTokens);
    let offset = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.byteLength) return controller.close();
        const chunk = bytes.subarray(offset, offset + 8_192);
        offset += chunk.byteLength;
        controller.enqueue(chunk);
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const dispatches: Dispatch[] = [];
  const adapter = await openRoleAdapter(sharedHost, process.cwd(), (call) => {
    dispatches.push(call);
    return "Question queued.";
  }, { contextTokens, outputTokens });
  try {
    const charges: number[] = [];
    const receipt = await adapter.activate({
      ...activation("fragmented-proposal", "miriam", miriamMemory, AbortSignal.timeout(20_000)),
      reportTokens(tokens) {
        charges.push(tokens);
        return true;
      },
    });
    assert.equal(receipt.outcome, "dispatched");
    assert.equal(requests, 1);
    assert.deepEqual(charges, [deltas + 20]);
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].name, "ask_gm");
    assert.deepEqual(dispatches[0].input, { question: longQuestion });
  } finally {
    await adapter.close();
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "provider-503-once" || mode === "provider-503-persistent") {
    await exerciseNativeProvider503(mode === "provider-503-once" ? 1 : 2);
  } else if (mode === "length-once" || mode === "length-persistent" || mode === "length-budget-exact" || mode === "length-budget-tiny") {
    await exerciseNativeLength(mode);
  } else if (mode === "length-after-read") {
    await exerciseLengthAfterRead();
  } else if (mode === "fragmented-proposal") {
    await exerciseFragmentedNativeProposal();
  } else {
    const trace = mode === "stalled-cancellation" ? await traceWorkerCancellation("stalled")
      : mode === "length-cancellation" ? await traceWorkerCancellation("length-retry")
        : await traceRoleService();
    console.log(JSON.stringify(trace));
  }
}
