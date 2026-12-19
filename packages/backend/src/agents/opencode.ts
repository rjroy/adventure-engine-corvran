import { lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { TemporaryProviderUnavailable } from "../activation-pause";
import { ProviderFailure, providerHttpFailure } from "./provider-diagnostics";
import { nativeModel } from "./role-rpc";
import { nativeTurn, type RoleService } from "./role-service";
import {
  roleInstructions, rolePrompt, roleTools, validInput, workerMessage, type RolePrompt, type RoleResult,
  type RoleTool, type WorkerInput,
} from "./role-protocol";

export const defaultRoleContextTokens = 8_192;
export const defaultRoleOutputTokens = 512;

type Budget = {
  model: string;
  contextTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
};

type ControlledProvider = Budget & {
  baseURL: string;
  apiKey: string;
  fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

export type OpenCodeProvider = ControlledProvider | (Budget & { service: RoleService });

type Identity<Participant extends string> = {
  activationID: string;
  adventureID: string;
  participantID: Participant;
};

export type RoleActivation<Participant extends string = string> = Identity<Participant>
  & Pick<RolePrompt, "instructions" | "context" | "grants" | "exchange">
  & {
    signal: AbortSignal;
    reportTokens?: (tokens: number) => void;
    outputTokens?: number;
  };

export type RoleDispatch<Participant extends string = string> = Identity<Participant>
  & NonNullable<RoleResult["proposal"]>;

function checkBudget(text: string, prompt: RolePrompt) {
  // Conservative preflight for byte-based tokenizers. Reserve output and count
  // the full wire request (including tool schemas), not just the user's text.
  if (Buffer.byteLength(text) + prompt.outputTokens > prompt.contextTokens) {
    throw new Error("Table context budget exceeded");
  }
}

const chatRequest = z.object({
  model: z.string(),
  stream: z.literal(true),
  stream_options: z.object({ include_usage: z.boolean() }).optional(),
  max_tokens: z.number().optional(),
  max_completion_tokens: z.number().optional(),
  messages: z.tuple([
    z.object({ role: z.literal("system"), content: z.string() }),
    z.object({ role: z.literal("user"), content: z.string() }),
  ]),
  tools: z.array(z.object({
    type: z.literal("function"),
    function: z.object({
      name: z.string(),
      description: z.string(),
      parameters: z.object({
        type: z.literal("object"),
        properties: z.record(z.string(), z.object({ type: z.literal("string") })),
        required: z.array(z.string()).optional(),
        additionalProperties: z.literal(false).optional(),
      }),
    }),
  })).optional(),
});

function providerBody(body: string, prompt: RolePrompt) {
  checkBudget(body, prompt);
  const parsed = chatRequest.safeParse(JSON.parse(body));
  if (!parsed.success) throw new Error("Unexpected Table provider request");
  const data = parsed.data;
  const tools = data.tools ?? [];
  if (data.model !== prompt.model || data.messages[0].content !== prompt.instructions
    || data.messages[1].content !== prompt.context
    || (data.max_tokens ?? data.max_completion_tokens) !== prompt.outputTokens
    || tools.length !== prompt.grants.length || !prompt.grants.every((name) => {
      const tool = tools.find((item) => item.function.name === name)?.function;
      const { description, fields } = roleTools[name];
      return tool?.description === description
        && Object.keys(tool.parameters.properties).length === fields.length
        && fields.every((key) => Object.hasOwn(tool.parameters.properties, key)
          && tool.parameters.required?.includes(key));
    })) {
    throw new Error("Table provider request exceeded role grants");
  }
  // Do not relay SDK headers, affinity keys or other unrelated metadata.
  return JSON.stringify(data);
}

async function complete(
  provider: ControlledProvider, prompt: RolePrompt, body: string, signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const payload = providerBody(body, prompt);
  const message = "Table provider completion failed";
  let res: Response;
  try {
    res = await provider.fetch(`${provider.baseURL}/chat/completions`, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
      body: payload,
    });
  } catch (error) {
    throw new ProviderFailure(message, {
      providerCategory: error instanceof DOMException && error.name === "TimeoutError" ? "timeout" : "transport",
    });
  }
  if (!res.ok) {
    const diagnostic = providerHttpFailure(res.status) ?? { providerCategory: "http_error" as const };
    // The failure status is sufficient. Do not read the upstream error body,
    // and do not let failure to cancel that body replace the known HTTP failure.
    await res.body?.cancel().catch(() => {});
    if (res.status === 503) throw new TemporaryProviderUnavailable();
    throw new ProviderFailure(message, diagnostic);
  }
  if (!res.body) throw new ProviderFailure(message, { providerCategory: "stream_error" });
  try {
    // Only one small completion is allowed. Bound the transport independently
    // of the requested token limit, which an endpoint need not honor.
    const chunks: Uint8Array[] = [];
    let size = 0;
    await res.body.pipeTo(new WritableStream<Uint8Array>({
      write(chunk) {
        size += chunk.byteLength;
        if (size > 1024 * 1024) throw new Error();
        chunks.push(chunk);
      },
    }), { signal });
    return Buffer.concat(chunks).toString();
  } catch {
    throw new ProviderFailure(message, { providerCategory: "stream_error" });
  }
}

// OpenAI-compatible streams may omit usage. Record the conservative wire
// estimate in that case so diagnostics still account for the request.
function completionTokens(stream: string, estimate: number) {
  const usage = z.object({ usage: z.object({ total_tokens: z.number().int().positive().safe() }) });
  for (const line of stream.split("\n").reverse()) {
    if (!line.startsWith("data:") || !line.includes('"usage"')) continue;
    try {
      const frame = usage.safeParse(JSON.parse(line.slice(5)));
      if (frame.success) return frame.data.usage.total_tokens;
    } catch {
      // Not a complete JSON data line. The SDK handles stream decoding.
    }
  }
  return estimate;
}

async function runWorker(
  directory: string, basePrompt: RolePrompt, provider: ControlledProvider, signal: AbortSignal,
  reportTokens?: RoleActivation["reportTokens"],
): Promise<RoleResult> {
  let prompt = basePrompt;
  const result = Promise.withResolvers<RoleResult>();
  const transport = new AbortController();
  let started = false;
  let root: string | undefined;
  let responded = false;
  let finished = false;
  const worker = Bun.spawn({
    cmd: [process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "opencode-worker.ts")],
    cwd: join(directory, "empty"),
    env: {
      PATH: "/usr/bin:/bin",
      HOME: join(directory, "home"),
      XDG_CONFIG_HOME: join(directory, "config"),
      XDG_DATA_HOME: join(directory, "data"),
      XDG_STATE_HOME: join(directory, "state"),
      XDG_CACHE_HOME: join(directory, "cache"),
      TMPDIR: directory,
    },
    stdin: "ignore", stdout: "ignore", stderr: "ignore",
    onDisconnect() {
      finished = true;
      result.reject(new Error("Table worker disconnected"));
    },
    ipc(raw: unknown, child) {
      if (signal.aborted) return;
      const parsed = workerMessage.safeParse(raw);
      if (!parsed.success) return result.reject(new Error("Invalid Table worker message"));
      const message = parsed.data;
      if (message.type === "failure") {
        finished = true;
        return result.reject(new Error(`OpenCode failed during ${message.phase}`));
      }
      if (message.type === "ready" && !started) {
        started = true;
        prompt = { ...basePrompt, instructions: roleInstructions(basePrompt) };
        child.send({ type: "start", prompt } satisfies WorkerInput);
      } else if (message.type === "request" && started && !root) {
        root = message.sessionID;
        void complete(provider, prompt, message.body, transport.signal).then((body) => {
          if (transport.signal.aborted) return;
          reportTokens?.(completionTokens(body, Buffer.byteLength(message.body) + prompt.outputTokens));
          responded = true;
          child.send({ type: "response", body } satisfies WorkerInput);
        }).catch(result.reject);
      } else if (message.type === "result" && responded && message.sessionID === root) {
        finished = true;
        result.resolve(message);
      } else {
        result.reject(new Error("Unexpected Table worker session or step"));
      }
    },
  });
  const abort = () => result.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    return await result.promise;
  } finally {
    transport.abort();
    signal.removeEventListener("abort", abort);
    const kill = setTimeout(() => worker.kill("SIGKILL"), 750);
    try {
      if (!started) {
        worker.kill("SIGKILL");
      } else if (!finished) {
        try {
          worker.send({ type: "cancel" } satisfies WorkerInput);
        } catch {
          worker.kill("SIGKILL");
        }
      }
      await worker.exited;
    } finally {
      clearTimeout(kill);
    }
  }
}

async function isolatedTurn(
  prompt: RolePrompt, provider: ControlledProvider, signal: AbortSignal, reportTokens?: RoleActivation["reportTokens"],
) {
  // SDK 2.5.1 checks system policy even with project:false and clean XDG roots.
  // Do not start the host where we cannot rule out machine-wide plugins.
  if (process.platform !== "linux" || await lstat("/etc/opencode").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  })) throw new Error("Cannot isolate machine-wide OpenCode configuration");
  const directory = await mkdtemp(join(tmpdir(), "corvran-role-"));
  try {
    await mkdir(join(directory, "empty"));
    signal.throwIfAborted();
    return await runWorker(directory, prompt, provider, signal, reportTokens);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function controlled(config: ControlledProvider) {
  const provider = { ...config, baseURL: config.baseURL.replace(/\/+$/, "") };
  const url = new URL(provider.baseURL);
  if (typeof provider.fetch !== "function"
    || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash
    || !provider.apiKey || !/^[\w.:-]+(?:\/[\w.:-]+)*$/.test(provider.model)) {
    throw new Error("Invalid controlled Table provider settings");
  }
  return provider;
}

export function openOpenCode<Participant extends string = string>(
  config: OpenCodeProvider,
  dispatch: (call: RoleDispatch<Participant>) => string,
) {
  const {
    model, contextTokens = defaultRoleContextTokens, inputTokens = contextTokens, outputTokens: outputLimit = defaultRoleOutputTokens,
  } = config;
  const provider = "service" in config
    ? { service: { client: config.service.client, location: { ...config.service.location } } }
    : controlled(config);
  if (("service" in provider && !nativeModel.test(model))
    || !Number.isSafeInteger(contextTokens) || !Number.isSafeInteger(outputLimit)
    || !Number.isSafeInteger(inputTokens) || inputTokens <= 0
    || outputLimit <= 0 || contextTokens <= outputLimit) {
    throw new Error("Invalid Table provider settings");
  }
  const consumed = new Set<string>();
  const shutdown = new AbortController();
  let running: Promise<RoleResult> | undefined;
  async function idle() {
    if (running) await Promise.allSettled([running]);
  }

  return {
    async activate(input: RoleActivation<Participant>) {
      const { activationID, adventureID, participantID, instructions, context } = input;
      const key = JSON.stringify([adventureID, activationID]);
      // The native service owns its execution deadline across attempts.
      const signals = [input.signal, shutdown.signal];
      if (!("service" in provider)) signals.push(AbortSignal.timeout(30_000));
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      if (running || consumed.has(key)) throw new Error("Busy or stale Table activation");
      const outputTokens = input.outputTokens ?? outputLimit;
      // The wire protocol enforces a combined limit. Express any separate
      // input ceiling there without changing the role protocol or its guards.
      const combinedLimit = Math.min(contextTokens, inputTokens + outputTokens);
      const grants: RoleTool[] = [...input.grants];
      const parsed = rolePrompt.safeParse({
        instructions, context, grants, model, contextTokens: combinedLimit, outputTokens, exchange: input.exchange,
      });
      if (!activationID || !adventureID || !participantID || !instructions.trim() || !context.trim()
        || outputTokens > outputLimit || outputTokens >= combinedLimit
        || new Set(grants).size !== grants.length || !parsed.success) {
        throw new Error("Invalid Table activation");
      }
      const prompt = parsed.data;
      checkBudget(roleInstructions(prompt) + context, prompt);
      consumed.add(key);
      running = "service" in provider
        ? nativeTurn(provider.service, prompt, signal, {
          contextTokens, inputTokens, reportTokens: input.reportTokens,
        })
        : isolatedTurn(prompt, provider, signal, input.reportTokens);
      try {
        const { sessionID, parentID, proposal, outcome } = await running;
        signal.throwIfAborted();
        // Commit at most one outward effect, after the root is idle. A provider
        // call ID is meaningful only within this immutable daemon-issued root.
        if (proposal) {
          if (outcome !== "proposed" || proposal.sessionID !== sessionID
            || !grants.includes(proposal.name) || !validInput(proposal.name, proposal.input)) {
            throw new ProviderFailure("Denied Table dispatch", { providerCategory: "invalid_tool_output" });
          }
          dispatch({ ...proposal, activationID, adventureID, participantID });
          return { sessionID, parentID, outcome: "dispatched" as const };
        }
        if (outcome === "proposed") {
          throw new ProviderFailure("Missing Table proposal", { providerCategory: "missing_tool_output" });
        }
        return { sessionID, parentID, outcome };
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      } finally {
        running = undefined;
      }
    },
    idle,
    async close() {
      shutdown.abort();
      await idle();
    },
  };
}
