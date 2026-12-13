import { Plugin } from "@opencode/plugin";
import { roleTools, validInput, type RolePrompt, type RoleResult, type RoleTool } from "../role-protocol";
import { pluginID, roleRpc } from "../role-rpc";

const names = Object.keys(roleTools) as RoleTool[];

class Turn {
  readonly controller = new AbortController();
  readonly finished = Promise.withResolvers<void>();
  readonly signal: AbortSignal;
  readonly model: { providerID: string; id: string };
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
    this.signal = AbortSignal.any([caller, this.controller.signal, AbortSignal.timeout(30_000)]);
    const slash = prompt.model.indexOf("/");
    this.model = { providerID: prompt.model.slice(0, slash), id: prompt.model.slice(slash + 1) };
  }

  reserve(bytes: number) {
    this.estimate = Math.max(this.estimate, bytes + this.prompt.outputTokens);
    if (this.estimate > this.prompt.contextTokens) throw new Error("Table context budget exceeded");
  }

  send(bytes: number) {
    this.signal.throwIfAborted();
    if (!this.shaped || this.requested) throw new Error("Unexpected Table provider request");
    this.reserve(bytes);
    this.requested = true;
  }

  receive(bytes: number) {
    this.received += bytes;
    if (!this.requested || this.received > 1024 * 1024) {
      this.controller.abort();
      throw new Error("Unexpected Table provider response");
    }
  }

  async cancel() {
    this.controller.abort();
    await this.finished.promise;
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
  await ctx.session.hook("retry", (event) => { event.decision = { retry: false }; });
  await ctx.session.hook("context", async (event) => {
    const turn = lookup(event.sessionID);
    if (turn.shaped) {
      // A tool normally schedules a continuation before the step-ended
      // subscriber gets CPU. Hold that request until interrupt retires the
      // root instead of failing the session ahead of its committed receipt.
      await turn.finished.promise;
      throw new Error("Unexpected Table model step");
    }
    const { instructions, context, grants, outputTokens } = turn.prompt;
    event.system = [{ type: "text", text: instructions }];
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
    turn.send((await event.request.clone().arrayBuffer()).byteLength);
  });
  await ctx.session.hook("http.response", (event) => {
    const { body, headers, status } = event.response;
    if (!body) return;
    // The SDK starts reading the upstream body before delivering this hook.
    // An abort in that gap still owns a stream which must be released.
    let turn: Turn;
    try {
      turn = lookup(event.sessionID);
    } catch (error) {
      cancelBody(body);
      throw error;
    }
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
    lookup(event.sessionID).send(Buffer.byteLength(event.frame));
  });
  await ctx.session.hook("experimental.ws.receive", (event) => {
    lookup(event.sessionID).receive(Buffer.byteLength(event.frame));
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
    for await (const event of ctx.event.subscribe({ types: ["session.step.ended"], signal })) {
      if (event.data.sessionID === session.id) return event.data;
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
    if (!turn.requested || (!ended && current.outcome !== "succeeded")
      || (ended && !["stop", "tool-calls"].includes(ended.finish))) {
      throw new Error("Table generation failed");
    }
    const usage = ended?.tokens ?? current.tokens;
    const input = usage.input + usage.cache.read + usage.cache.write;
    const output = usage.output + usage.reasoning;
    const tokens = input && output ? input + output : Math.max(input + output, turn.estimate);
    const result: RoleResult = {
      type: "result", ...target, ...(turn.proposal ? { proposal: turn.proposal } : {}),
      outcome: turn.proposal ? "proposed" : turn.attempted ? "denied" : "no-call",
    };
    return { result, tokens, output };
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
