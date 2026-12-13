import { openOpenCode, type RoleActivation, type RoleDispatch } from "../../src/agents/opencode";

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
const model = { id: "fixture" };
const baseURL = "http://table-provider.invalid/v1";

type Activation = RoleActivation<keyof typeof roleInstructions>;
type Dispatch = RoleDispatch<Activation["participantID"]>;
type ToolName = Activation["grants"][number];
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

const grants = {
  miriam: ["ask_gm", "yield_turn"],
  caldris: ["ask_gm", "yield_turn"],
  gm: ["answer_question"],
} as const;

function activation(
  activationID: string,
  participantID: Activation["participantID"],
  context: string,
  signal = AbortSignal.timeout(5_000),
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

export async function traceRoles() {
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
  let mailbox: string | undefined;
  let pending: string | undefined;
  let turnIndex = 0;
  let replayProviderCalls = 0;
  let safeTransport = true;
  const adapter = openOpenCode<Activation["participantID"]>({
    baseURL, model: model.id, apiKey,
    async fetch(input, init) {
      const request = new Request(input, init);
      assertCompletionRequest(request);
      safeTransport &&= request.redirect === "error"
        && request.headers.get("authorization") === `Bearer ${apiKey}`
        && request.headers.get("content-type") === "application/json"
        && Array.from(request.headers.keys()).every((key) => key === "authorization" || key === "content-type");
      const turn = turns[turnIndex];
      if (!turn) {
        replayProviderCalls++;
        return completion();
      }
      const body = await request.json() as ProviderRequest;
      requests[turnIndex].push(body);
      return completion(requests[turnIndex].length === 1 ? turn.call : undefined);
    },
  }, (call) => {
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
    } catch (error) {
      replayDenied = error instanceof Error && error.message === "Busy or stale Table activation";
    }
  } finally {
    await adapter.close();
  }

  // Report shapes and presence flags only rather than dumping provider prompts.
  const privateCanaries = { miriamMemory, caldrisMemory, gmMemory, miriamTurnOnly, reply, question };
  return {
    receipts,
    dispatches,
    replayDenied,
    replayProviderCalls,
    safeTransport,
    observations: requests.map((calls, i) => ({
      participantID: turns[i].participantID,
      providerCalls: calls.map(({ messages, tools }) => {
        const text = JSON.stringify(messages);
        const system = JSON.stringify(messages.filter(({ role }) => role === "system"));
        return {
          messageRoles: messages.map(({ role }) => role),
          ownRoleInstructions: system.includes(roleInstructions[turns[i].participantID]),
          foreignRoleInstructions: Object.entries(roleInstructions)
            .filter(([role, instructions]) => role !== turns[i].participantID && text.includes(instructions))
            .map(([role]) => role),
          inheritedInstructions: text.includes(inheritedCanary) || text.includes(projectCanary),
          codingHarness: system.includes("You are an AI agent running in OpenCode"),
          leakedDaemonIDs: [adventureID, ...turns.map((_, i) => `activation-${i + 1}`),
            ...receipts.map(({ sessionID }) => sessionID)].some((id) => text.includes(id)),
          tools: (tools ?? []).map(({ function: tool }) => tool.name).sort(),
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

async function traceCancellation() {
  const entered = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("Fixture paused mid-completion");
  let cancelledBody = false;
  let providerCalls = 0;
  let providerSignal: AbortSignal | undefined;
  let recoveryContextIsolated = false;
  const dispatches: Dispatch[] = [];
  const adapter = openOpenCode<Activation["participantID"]>({
    baseURL, model: model.id, apiKey,
    async fetch(input, init) {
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
        cancel() { cancelledBody = true; },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  }, (call) => {
    dispatches.push(call);
    return "Turn yielded.";
  });
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]);
    const result = adapter.activate(activation("cancelled", "miriam", miriamMemory, signal))
      .then(() => false, (error: unknown) => error === reason);
    await Promise.race([
      entered.promise,
      result.then(() => { throw new Error("Activation settled before the provider body stalled"); }),
    ]);
    controller.abort(reason);
    const abortedWithReason = await result;
    const recovery = await adapter.activate(activation("after-cancel", "caldris", caldrisMemory));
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
    await adapter.close();
  }
}

export async function traceStageZero() {
  return { roles: await traceRoles(), cancellation: await traceCancellation() };
}

if (import.meta.main) {
  console.log(JSON.stringify(await traceStageZero()));
}
