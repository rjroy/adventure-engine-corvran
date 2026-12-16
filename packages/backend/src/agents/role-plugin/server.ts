import { Plugin } from "@opencode/plugin";
import type { SessionRetry } from "@opencode/plugin/promise/session";
import { providerHttpFailure, providerSessionFailure } from "../provider-diagnostics";
import { roleInstructions, roleTools, validInput, type RolePrompt, type RoleResult, type RoleTool } from "../role-protocol";
import { nativeGenerationTimeoutMs, pluginID, roleRpc } from "../role-rpc";

const names = Object.keys(roleTools) as RoleTool[];
const retryDelayMs = 250;
// Longer provider deferrals belong to a paused turn, not a held activation.
const maxRetryDelayMs = 5_000;
const minResponseBytes = 1024 * 1024;
const maxResponseBytes = 16 * 1024 * 1024;
// A provider can send one JSON/SSE envelope per token-sized delta.
const responseBytesPerOutputToken = 512;

class Turn {
  readonly controller = new AbortController();
  readonly finished = Promise.withResolvers<void>();
  readonly signal: AbortSignal;
  readonly model: { providerID: string; id: string };
  private readonly responseByteLimit: number;
  private readonly deadline = performance.now() + nativeGenerationTimeoutMs;
  private retried = false;
  private transport?: "http" | "ws";
  private httpStatus?: number;
  private wsResponse?: 503 | "other";
  private sessionFailure?: ReturnType<typeof providerSessionFailure>;
  providerUnavailable = false;
  sessionID?: string;
  shaped = false;
  requested = false;
  estimate = 0;
  received = 0;
  attempted = false;
  releaseBody?: () => void;
  allowed?: { name: RoleTool; id: string };
  proposal?: RoleResult["proposal"];

  constructor(readonly prompt: RolePrompt, caller: AbortSignal) {
    this.signal = AbortSignal.any([caller, this.controller.signal, AbortSignal.timeout(nativeGenerationTimeoutMs)]);
    this.responseByteLimit = Math.min(maxResponseBytes, Math.max(minResponseBytes, prompt.outputTokens * responseBytesPerOutputToken));
    const slash = prompt.model.indexOf("/");
    this.model = { providerID: prompt.model.slice(0, slash), id: prompt.model.slice(slash + 1) };
  }

  reserve(bytes: number) {
    this.estimate = Math.max(this.estimate, bytes + this.prompt.outputTokens);
    if (this.estimate > this.prompt.contextTokens) throw new Error("Table context budget exceeded");
  }

  send(transport: "http" | "ws", bytes: number) {
    this.signal.throwIfAborted();
    if (!this.shaped || this.requested) throw new Error("Unexpected Table provider request");
    this.reserve(bytes);
    this.transport = transport;
    this.requested = true;
  }

  receiveHttp(status: number) {
    if (this.transport !== "http" || !this.requested) throw new Error("Unexpected Table provider response");
    this.httpStatus = status;
  }

  receiveWebSocket(frame: string) {
    this.receive(Buffer.byteLength(frame));
    if (this.transport !== "ws") throw new Error("Unexpected Table provider frame");
    // 2.5.1 classifies these frames as provider.internal but does not carry
    // their numeric status into SessionError. Only a first, terminal error
    // frame can prove a rejection before any streamed response.
    this.wsResponse = !this.wsResponse && unavailableFrame(frame) ? 503 : "other";
  }

  recordFailure({ type, status }: Pick<SessionRetry["error"], "type" | "status">) {
    const providerStatus = providerHttpFailure(this.httpStatus)?.providerStatus ?? status;
    this.sessionFailure = providerSessionFailure(type, providerStatus) ?? this.sessionFailure;
  }

  get diagnostic() {
    return this.sessionFailure ?? providerHttpFailure(this.httpStatus);
  }

  retry({ error, model }: SessionRetry): SessionRetry["decision"] {
    const stop = { retry: false } as const;
    if (model.providerID !== this.model.providerID || model.id !== this.model.id) return stop;
    this.recordFailure(error);
    if (!this.requested || this.attempted || this.proposal || error.type !== "provider.internal") return stop;
    const unavailable = this.transport === "http"
      ? error.status === 503 && this.httpStatus === 503
      : this.wsResponse === 503 && (error.status === undefined || error.status === 503);
    if (!unavailable) return stop;

    const delay = error.retryAfterMs ?? retryDelayMs;
    if (this.retried || !Number.isSafeInteger(delay) || delay < 0
      || delay > maxRetryDelayMs || performance.now() + delay >= this.deadline) {
      this.providerUnavailable = true;
      return stop;
    }
    this.retried = true;
    // The runner rebuilds and reshapes the same root's request on retry.
    // Reopen that gate once, without resetting usage or tool-dispatch guards.
    this.releaseBody?.();
    this.releaseBody = undefined;
    this.shaped = false;
    this.requested = false;
    this.transport = undefined;
    this.httpStatus = undefined;
    this.wsResponse = undefined;
    this.sessionFailure = undefined;
    return { retry: true, delay };
  }

  receive(bytes: number) {
    this.received += bytes;
    if (!this.requested || this.received > this.responseByteLimit) {
      this.controller.abort();
      throw new Error("Unexpected Table provider response");
    }
  }

  async cancel() {
    this.controller.abort();
    await this.finished.promise;
  }
}

function unavailableFrame(frame: string) {
  try {
    const value: unknown = JSON.parse(frame);
    if (!value || typeof value !== "object" || !("type" in value)
      || (value.type !== "error" && value.type !== "response.failed")) return false;
    // Match the SDK's field precedence without inspecting error text.
    const status = "status" in value && typeof value.status === "number" ? value.status
      : "status_code" in value ? value.status_code : undefined;
    return status === 503;
  } catch {
    return false;
  }
}

type Lookup = (sessionID: string) => Turn;

async function registerTools(ctx: Plugin.Context, lookup: Lookup) {
  await ctx.tool.transform((editor) => {
    for (const tool of editor.list()) editor.remove(tool.id);
    for (const name of names) {
      const { description, fields } = roleTools[name];
      editor.add({
        name, description, options: { codemode: false },
        input: {
          type: "object",
          properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
          required: [...fields],
          additionalProperties: false,
        },
        execute(input: unknown, call) {
          const turn = lookup(call.sessionID);
          call.signal.throwIfAborted();
          if (turn.proposal || turn.allowed?.id !== call.id || turn.allowed.name !== name || !validInput(name, input)) {
            throw new Error("Denied Table proposal");
          }
          turn.proposal = { sessionID: call.sessionID, callID: call.id, name, input };
          return Promise.resolve({ content: "End of activation." });
        },
      });
    }
  });
  // The Location excludes opencode.tool.input.repair, which otherwise
  // silently removes identity fields before this hook sees the arguments.
  await ctx.tool.hook("execute.before", (call) => {
    const turn = lookup(call.sessionID);
    const name = turn.prompt.grants.find((name) => name === call.tool);
    const repeated = turn.attempted;
    turn.attempted = true;
    if (repeated || !turn.requested || !name || call.codemode || !validInput(name, call.input)) {
      throw new Error("Denied Table tool call");
    }
    turn.allowed = { name, id: call.id };
  });
}

// cancel() closes the local stream immediately, but its promise waits for
// the provider's cleanup. Never pass that promise to the SDK stream finalizer
// or ticket retirement: a stalled provider would also block Location shutdown.
function cancelBody(source: Pick<ReadableStream<Uint8Array>, "cancel">) {
  void source.cancel().catch(() => {
    console.warn("Table provider body cancellation failed");
  });
}

async function registerBoundary(ctx: Plugin.Context, lookup: Lookup) {
  await ctx.session.hook("retry", (event) => { event.decision = lookup(event.sessionID).retry(event); });
  await ctx.session.hook("context", async (event) => {
    const turn = lookup(event.sessionID);
    if (turn.shaped) {
      // A tool normally schedules a continuation before the step-ended
      // subscriber gets CPU. Hold that request until interrupt retires the
      // root instead of failing the session ahead of its committed receipt.
      await turn.finished.promise;
      throw new Error("Unexpected Table model step");
    }
    const { context, grants, outputTokens } = turn.prompt;
    event.system = [{ type: "text", text: roleInstructions(turn.prompt) }];
    event.messages = [{ role: "user", content: [{ type: "text", text: context }] }];
    event.options = { maxTokens: outputTokens };
    event.tools = Object.fromEntries(grants.map((name) => {
      if (!Object.hasOwn(event.tools, name)) throw new Error("Missing Table grant");
      return [name, event.tools[name]];
    }));
    // Include schemas even when a native transport compresses the final body.
    turn.reserve(Buffer.byteLength(JSON.stringify({
      system: event.system, messages: event.messages, tools: event.tools, options: event.options,
    })));
    turn.shaped = true;
  });
  await ctx.session.hook("model.request", (event) => {
    const turn = lookup(event.sessionID);
    if (event.kind !== "primary" || !turn.shaped || turn.requested
      || event.model.providerID !== turn.model.providerID || event.model.id !== turn.model.id) {
      throw new Error("Unexpected Table model");
    }
  });
  await ctx.session.hook("http.request", async (event) => {
    const turn = lookup(event.sessionID);
    if (event.kind !== "primary" || event.request.method !== "POST") throw new Error("Unexpected Table request");
    turn.send("http", (await event.request.clone().arrayBuffer()).byteLength);
  });
  await ctx.session.hook("http.response", (event) => {
    const { body, headers, status } = event.response;
    // The SDK starts reading the upstream body before delivering this hook.
    // An abort in that gap still owns a stream which must be released.
    let turn: Turn;
    try {
      turn = lookup(event.sessionID);
      turn.receiveHttp(status);
    } catch (error) {
      if (body) cancelBody(body);
      throw error;
    }
    if (!body) return;
    // Interrupting a pipeThrough during its first pull can leave OpenCode's
    // upstream reader stalled. Cancel the reader directly, once.
    const reader = body.getReader();
    let released = false;
    turn.releaseBody = () => {
      if (released) return;
      released = true;
      cancelBody(reader);
    };
    const bounded = new ReadableStream<Uint8Array>({
      async pull(stream) {
        const chunk = await reader.read();
        if (chunk.done) return stream.close();
        turn.receive(chunk.value.byteLength);
        stream.enqueue(chunk.value);
      },
      cancel: turn.releaseBody,
    });
    event.response = new Response(bounded, { headers, status });
  });
  await ctx.session.hook("experimental.ws.send", (event) => {
    if (event.kind !== "primary") throw new Error("Unexpected Table frame");
    lookup(event.sessionID).send("ws", Buffer.byteLength(event.frame));
  });
  await ctx.session.hook("experimental.ws.receive", (event) => {
    lookup(event.sessionID).receiveWebSocket(event.frame);
  });
}

async function run(ctx: Plugin.Context, turn: Turn) {
  const { prompt, signal } = turn;
  const session = await ctx.session.create({
    model: turn.model, title: "Table activation",
    // Removing tools alone doesn't disable OpenCode's synthetic execute.
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      ...prompt.grants.map((action) => ({ action, resource: "*", effect: "allow" as const })),
    ],
  }, { signal });
  if (session.parentID != null || session.location.directory !== ctx.location.directory) {
    throw new Error("Expected a Table root in the plugin Location");
  }
  turn.sessionID = session.id;
  const target = { sessionID: session.id };
  // A tool can run before the provider has even finished streaming. Wait
  // for a committed step (including usage), not just a tool callback.
  const step = async () => {
    for await (const event of ctx.event.subscribe({ types: ["session.step.ended", "session.step.failed"], signal })) {
      if (event.data.sessionID !== session.id) continue;
      if (event.type === "session.step.ended") return event.data;
      // An in-stream failure may bypass the retry hook. Capture only safe metadata;
      // a failed step is not a completion and must not stop the session early.
      turn.recordFailure(event.data.error);
    }
    throw new Error("Table event stream closed");
  };
  let stopped = false;
  try {
    // Never hand private text to the prompt/mention resolver.
    const ended = await Promise.race([
      step(),
      ctx.session.prompt({ ...target, text: "Take your turn." }, { signal })
        .then(() => ctx.session.wait(target, { signal })).then(() => undefined),
    ]);
    signal.throwIfAborted();
    if (ended) await ctx.session.interrupt({ ...target, resume: false });
    stopped = true;
    const current = await ctx.session.get(target, { signal });
    if (!ended && current.outcome === "failed" && turn.providerUnavailable) {
      return { failure: "provider-unavailable" as const };
    }
    if (!turn.requested || (!ended && current.outcome !== "succeeded")
      || (ended && !["stop", "tool-calls", "length"].includes(ended.finish))) {
      throw new Error("Table generation failed");
    }
    const usage = ended?.tokens ?? current.tokens;
    const input = usage.input + usage.cache.read + usage.cache.write;
    const output = usage.output + usage.reasoning;
    const tokens = input && output ? input + output : Math.max(input + output, turn.estimate);
    // A tool can have executed inside this root before the finish event.
    // Report the truncated step's usage, but never return its proposal.
    if (ended?.finish === "length") {
      return { failure: "length" as const, tokens, output, estimatedInput: turn.estimate - prompt.outputTokens };
    }
    const result: RoleResult = {
      type: "result", ...target, ...(turn.proposal ? { proposal: turn.proposal } : {}),
      outcome: turn.proposal ? "proposed" : turn.attempted ? "denied" : "no-call",
    };
    return { result, tokens, output };
  } catch (error) {
    signal.throwIfAborted();
    const diagnostic = turn.diagnostic;
    if (diagnostic) return { failure: "provider" as const, diagnostic };
    throw error;
  } finally {
    turn.releaseBody?.();
    if (!stopped) await ctx.session.interrupt({ ...target, resume: false });
  }
}

export default Plugin.define({
  id: pluginID,
  async setup(ctx) {
    // One registry per Location, never module-global. The server creates the
    // root; neither RPC clients nor model arguments may nominate an existing one.
    const tickets = new Map<string, Turn>();
    const lookup: Lookup = (sessionID) => {
      const turn = Array.from(tickets.values()).find((turn) => turn.sessionID === sessionID);
      if (!turn) throw new Error("Unbound Table session");
      turn.signal.throwIfAborted();
      return turn;
    };
    await registerTools(ctx, lookup);
    await registerBoundary(ctx, lookup);
    await ctx.rpc.register(roleRpc, {
      async activate({ nonce, prompt }, { signal }) {
        if (tickets.has(nonce)) throw new Error("Duplicate Table activation");
        const turn = new Turn(prompt, signal);
        tickets.set(nonce, turn);
        try {
          return await run(ctx, turn);
        } finally {
          tickets.delete(nonce);
          turn.controller.abort();
          turn.finished.resolve();
        }
      },
      async cancel({ nonce }) {
        const turn = tickets.get(nonce);
        if (turn) await turn.cancel();
        return Boolean(turn);
      },
    });
    return async () => {
      await Promise.all(Array.from(tickets.values(), (turn) => turn.cancel()));
    };
  },
});
