import { Plugin } from "@opencode/plugin";
import { OpenCode } from "@opencode/sdk";
import {
  roleTools, validInput, type RolePrompt, type RoleResult, type RoleTool,
  type WorkerInput, type WorkerMessage,
} from "./role-protocol";

// One Bun process, one embedded host, one root. In particular, plugin registrations
// and the SDK's in-memory session store cannot outlive this activation.
const start = Promise.withResolvers<RolePrompt>();
const response = Promise.withResolvers<Response>();
const stop = Promise.withResolvers<void>();
const controller = new AbortController();
const { signal } = controller;
const baseURL = "https://corvran.invalid/v1";
const providerID = "corvran";
const inputRepair = "opencode.tool.input.repair";
let phase: Extract<WorkerMessage, { type: "failure" }>["phase"] = "startup";
let root: string | undefined;
let primary = false;
let requested = false;
let attempted = false;
let proposal: RoleResult["proposal"];

function send(message: WorkerMessage) {
  if (!process.send) throw new Error("Missing Table IPC channel");
  process.send(message);
}

function cancel() {
  controller.abort();
  response.resolve(new Response(null, { status: 499 }));
  stop.resolve();
}

process.on("disconnect", cancel);
process.on("message", (message: WorkerInput) => {
  switch (message.type) {
    case "start":
      start.resolve(message.prompt);
      break;
    case "cancel":
      cancel();
      break;
    case "response":
      response.resolve(new Response(message.body, {
        headers: { "content-type": "text/event-stream" },
      }));
      break;
  }
});

function rolePlugin(prompt: RolePrompt) {
  const grants = new Set<string>(prompt.grants);
  return Plugin.define({
    id: "corvran-role",
    async setup(ctx) {
      await ctx.tool.transform((editor) => {
        for (const tool of editor.list()) editor.remove(tool.id);
        for (const name of prompt.grants) {
          const { fields, description } = roleTools[name];
          editor.add({
            name,
            description,
            options: { codemode: false },
            input: {
              type: "object",
              properties: Object.fromEntries(fields.map((field) => [field, { type: "string" }])),
              required: [...fields],
              additionalProperties: false,
            },
            execute(input: unknown, call) {
              if (!proposal && !signal.aborted && !call.signal.aborted && call.sessionID === root
                && requested && validInput(name, input)) {
                proposal = { name, input, sessionID: call.sessionID, callID: call.id };
              }
              stop.resolve();
              return Promise.resolve({ content: "End of activation." });
            },
          });
        }
      });
      // With SDK repair disabled, this sees the arguments before schema decoding.
      await ctx.tool.hook("execute.before", (call) => {
        if (attempted || signal.aborted || call.sessionID !== root || !requested
          || call.codemode || !grants.has(call.tool) || !validInput(call.tool as RoleTool, call.input)) {
          attempted = true;
          stop.resolve();
          throw new Error("Denied Table tool call");
        }
        attempted = true;
      });
      await ctx.session.hook("context", (event) => {
        if (event.sessionID !== root || requested) {
          stop.resolve();
          throw new Error("Unexpected Table model step");
        }
        event.system = [{ type: "text", text: prompt.instructions }];
        event.messages = [{ role: "user", content: [{ type: "text", text: prompt.context }] }];
        event.options.maxTokens = prompt.outputTokens;
        primary = true;
      });
      await ctx.session.hook("retry", (event) => { event.decision = { retry: false }; });
    },
  });
}

async function providerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  if (!root || !primary || requested || signal.aborted || request.method !== "POST"
    || request.url !== `${baseURL}/chat/completions`) {
    return new Response(null, { status: 403 });
  }
  requested = true;
  send({ type: "request", sessionID: root, body: await request.text() });
  return response.promise;
}

async function run(prompt: RolePrompt): Promise<RoleResult> {
  const model = { providerID, id: prompt.model };
  const host = await OpenCode.create({
    config: {
      project: false,
      claude: false,
      content: JSON.stringify({
        model: `${providerID}/${model.id}`,
        enabled_providers: [providerID],
        // In 2.5.1 this built-in runs before application execute.before hooks
        // and deletes unexpected keys from otherwise complete, closed objects.
        plugins: [`-${inputRepair}`],
        compaction: { auto: false, background: false },
        provider: {
          [providerID]: {
            npm: "@ai-sdk/openai-compatible",
            name: "Table",
            options: { baseURL, apiKey: "ipc" },
            models: {
              [model.id]: {
                name: "Role",
                tool_call: true,
                limit: { context: prompt.contextTokens, output: prompt.outputTokens },
              },
            },
          },
        },
      }),
    },
    instructions: { claude: false },
    models: { fetch: false, snapshot: false },
    events: { persist: false },
    fs: { filewatcher: false, fff: false },
    fetch: providerFetch,
    plugins: [rolePlugin(prompt)],
  });
  try {
    phase = "session";
    const location = { directory: process.cwd() };
    const session = await host.sessions.create({
      location,
      title: "Table activation",
      model,
      // Removing registered tools alone does not disable the SDK's synthetic `execute`.
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        ...prompt.grants.map((action) => ({ action, resource: "*", effect: "allow" as const })),
      ],
    }, { signal });
    if (session.parentID != null) throw new Error("Expected a root session");
    const plugins = await host.plugin.list({ location }, { signal });
    if (plugins.data.some(({ id }) => id === inputRepair)) {
      throw new Error("Cannot validate original Table tool arguments");
    }
    root = session.id;
    const target = { sessionID: root };
    phase = "prompt";
    // Don't feed game text to the SDK's prompt/mention machinery. The context
    // hook supplies the exact user message at the model boundary.
    await host.sessions.prompt({ ...target, text: "Take your turn." }, { signal });
    phase = "generation";
    const idle = host.experimental.session.wait(target, { signal });
    await Promise.race([idle, stop.promise]);
    if (attempted || signal.aborted) {
      await host.sessions.interrupt({ ...target, resume: false });
    } else if ((await host.sessions.get(target)).outcome === "failed") {
      throw new Error("Table generation failed");
    }
    signal.throwIfAborted();
    if (!requested) throw new Error("Missing Table request");
    return {
      type: "result", ...target, parentID: session.parentID, proposal,
      outcome: proposal ? "proposed" : attempted ? "denied" : "no-call",
    };
  } finally {
    const previous = phase;
    phase = "shutdown";
    await host.close();
    phase = previous;
  }
}

try {
  send({ type: "ready" });
  send(await run(await start.promise));
} catch {
  // SDK errors can contain the complete prompt, provider body, and HTTP headers.
  if (process.connected) send({ type: "failure", phase });
} finally {
  if (process.connected) process.disconnect();
}
