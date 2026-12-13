import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";
import type { OpenCode } from "@opencode/sdk";
import type { RoleActivation, RoleDispatch } from "../../src/agents/opencode";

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
  messages: readonly { role: string; content: unknown }[];
  tools?: readonly { function: { name: string; parameters?: unknown } }[];
};
type ScriptedCall = { name: ToolName; input: Record<string, string> };

function completion(call?: ScriptedCall) {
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
      choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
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

async function startHost(fetch: ProviderFetch) {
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
            models: { [model.id]: { name: "Fixture", tool_call: true, limit: { context: 8192, output: 512 } } },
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
) {
  const { openOpenCode } = await import("../../src/agents/opencode");
  return openOpenCode<Activation["participantID"]>({
    service: { client, location: { directory } },
    model: modelID,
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

async function traceCancellation(host: OpenCode.Interface, route: RouteProvider, stallsOnCancel = false) {
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("Fixture paused mid-completion");
  let cancelledBody = false;
  let providerCalls = 0;
  let providerSignal: AbortSignal | undefined;
  let recoveryContextIsolated = false;
  const dispatches: Dispatch[] = [];
  const upstreamCancel = new Promise<void>(() => {});
  async function respond(input: RequestInfo | URL, init?: RequestInit) {
    const request = new Request(input, init);
    assertCompletionRequest(request);
    const body = await request.text();
    providerCalls++;
    if (providerCalls !== 1) {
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
    const result = adapter.activate(activation("cancelled", "miriam", miriamMemory, signal))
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
    };
  } finally {
    await within("Role adapter close", adapter.close(), 4_000);
  }
}

async function startFixture() {
  // SDK 2.5.1 also looks in /etc/opencode. Do not load a real machine policy
  // or its plugins in this fixture even if the process has private XDG roots.
  if (process.platform !== "linux" || await lstat("/etc/opencode").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  })) throw new Error("Cannot isolate fixture from machine-wide OpenCode configuration");
  let provider: ProviderFetch = () => Promise.reject(new Error("Fixture provider not configured"));
  const route: RouteProvider = (fetch) => { provider = fetch; };
  const host = await startHost((input, init) => provider(input, init));
  return { host, route };
}

export async function traceRoleService() {
  const { host, route } = await startFixture();
  await using sharedHost = host;
  return { roles: await traceRoles(sharedHost, route), cancellation: await traceCancellation(sharedHost, route) };
}

export async function traceStalledCancellation() {
  const { host, route } = await startFixture();
  let cancellation: Awaited<ReturnType<typeof traceCancellation>>;
  try {
    cancellation = await traceCancellation(host, route, true);
  } finally {
    await within("Shared OpenCode host close", host.close(), 4_000);
  }
  return cancellation;
}

if (import.meta.main) {
  const trace = process.argv[2] === "stalled-cancellation" ? await traceStalledCancellation() : await traceRoleService();
  console.log(JSON.stringify(trace));
}
