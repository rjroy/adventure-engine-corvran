import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenCodeClient } from "@opencode/client";
import { ExchangeTokenBudgetExhausted, TemporaryProviderUnavailable } from "../activation-pause";
import { ProviderFailure } from "./provider-diagnostics";
import type { RolePrompt, RoleResult } from "./role-protocol";
import { nativeGenerationTimeoutMs, pluginID, roleRpc } from "./role-rpc";

// Both SDK.Interface and the standalone client expose these methods. There is
// deliberately no access to host shutdown or process-wide plugin injection.
export type RoleService = {
  client: {
    plugin: Pick<OpenCodeClient["plugin"], "list">;
    rpc: OpenCodeClient["rpc"];
  };
  location: { directory: string };
};

const source = join(import.meta.dir, "role-plugin");
const builtins = [
  "opencode.agent", "opencode.models.dev", "opencode.config.provider", "opencode.config.compaction",
  "opencode.provider.openai", "opencode.provider.chatgpt", "opencode.provider.openai-context-caps",
  "opencode.provider.opencode", "opencode.config.policy",
];
const configuration = JSON.stringify({
  // The wildcard disables inherited registrations, but only plugin.use
  // prevents earlier external declarations from even importing their modules.
  policies: [
    { action: "plugin.use", resource: "*", effect: "deny" },
    { action: "plugin.use", resource: source, effect: "allow" },
    { action: "mcp.use", resource: "*", effect: "deny" },
    { action: "skill.use", resource: "*", effect: "deny" },
  ],
  plugins: ["-*", ...builtins, source],
  compaction: { auto: false, background: false },
  automations: false,
}, null, 2) + "\n";

// Persist the config, not activation state. The service can cache a Location,
// restart or reopen a persisted root after the adapter has closed.
async function provision(directory: string) {
  if (!isAbsolute(directory) || /[*?]/.test(source)) throw new Error("Invalid Table Location");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)
    || await realpath(directory) !== directory) throw new Error("Unsafe Table Location");
  const entries = await readdir(directory);
  if (entries.some((file) => file !== "opencode.json" && file !== "AGENTS.md" && !file.startsWith(".corvran-"))) {
    throw new Error("Expected a dedicated Table Location");
  }
  const destination = join(directory, "opencode.json");
  if (!entries.includes("opencode.json")) {
    const temp = join(directory, `.corvran-${crypto.randomUUID()}`);
    await writeFile(temp, configuration, { flag: "wx", mode: 0o600 });
    try {
      // Publish atomically without replacing a concurrent writer's file.
      await link(temp, destination).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    } finally {
      await unlink(temp);
    }
  }
  const file = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== info.uid || (stat.mode & 0o022)
      || stat.size !== Buffer.byteLength(configuration) || await file.readFile("utf8") !== configuration) {
      throw new Error("Unexpected Table Location configuration");
    }
  } finally {
    await file.close();
  }
}

export class RoleInventoryTimeout extends DOMException {
  constructor() { super("Timed out waiting for the Table plugin inventory", "TimeoutError"); }
}

async function waitForRoleInventory({ client, location }: RoleService, signal: AbortSignal) {
  // 2.5.1 publishes the inventory atomically, but plugin.list on a cold
  // Location returns [] before that first activation finishes. Even the
  // two guarded builtins are absent then. Never retry a populated inventory.
  const deadline = AbortSignal.timeout(10_000);
  const ready = AbortSignal.any([signal, deadline]);
  try {
    const list = () => client.plugin.list({ location }, { signal: ready });
    let listing = await list();
    for (let ms = 10; !listing.data.length; ms = Math.min(ms * 2, 250)) {
      await delay(ms, undefined, { signal: ready });
      listing = await list();
    }
    ready.throwIfAborted();
    return listing;
  } catch (error) {
    // The SDK and delay may wrap the abort. Check which signal actually won.
    if (deadline.aborted && ready.reason === deadline.reason) throw new RoleInventoryTimeout();
    throw error;
  }
}

export async function prepareRoleService(service: RoleService, signal: AbortSignal) {
  const { location } = service;
  signal.throwIfAborted();
  await provision(location.directory);
  signal.throwIfAborted();
  const listing = await waitForRoleInventory(service, signal);
  if (listing.location.directory !== location.directory) throw new Error("Unexpected Table plugin Location");
  const expected = new Set(builtins);
  let local = false;
  for (const plugin of listing.data) {
    if (plugin.state.status !== "active" || !plugin.id) throw new Error("Inactive Table Location plugin");
    if (plugin.source.type === "builtin" && expected.delete(plugin.id)) continue;
    if (local || plugin.id !== pluginID || !plugin.features.server
      || plugin.source.type !== "local" || plugin.source.path !== source) {
      throw new Error("Unexpected Table Location plugin");
    }
    local = true;
  }
  if (!local) expected.add(pluginID);
  if (expected.size) throw new Error(`Missing Table Location plugins: ${[...expected].join(", ")}`);
}

export async function nativeTurn(
  service: RoleService, prompt: RolePrompt, caller: AbortSignal,
  { contextTokens, inputTokens, tokenBudget, reportTokens }: {
    contextTokens: number;
    inputTokens: number;
    tokenBudget?: number;
    reportTokens?: (tokens: number) => boolean;
  },
): Promise<RoleResult> {
  const { client, location } = service;
  // Provisioning, the original root and a possible replacement share one clock.
  const signal = AbortSignal.any([caller, AbortSignal.timeout(nativeGenerationTimeoutMs)]);
  await prepareRoleService(service, signal);
  const rpc = client.rpc(roleRpc);

  async function generate(attempt: RolePrompt) {
    signal.throwIfAborted();
    const nonce = crypto.randomUUID();
    const raw = await rpc.activate({ nonce, prompt: { ...attempt, grants: [...attempt.grants] } }, { location, signal })
      .catch(async () => {
        // A dropped HTTP call doesn't necessarily stop a running session. Wait
        // for the plugin to retire just this ticket, without the aborted signal.
        try {
          await rpc.cancel({ nonce }, { location, signal: AbortSignal.timeout(3_000) });
        } finally {
          signal.throwIfAborted();
        }
        throw new Error("Table OpenCode generation failed");
      });
    signal.throwIfAborted();
    // 2.5.1 validates at the RPC server, but its client returns raw JSON.
    const response = roleRpc.methods.activate.output.safeParse(raw);
    if (!response.success) throw new Error("Invalid Table activation receipt");
    const data = response.data;
    if ("failure" in data) {
      if (data.failure === "provider-unavailable") throw new TemporaryProviderUnavailable();
      if (data.failure === "provider") throw new ProviderFailure("Table OpenCode generation failed", data.diagnostic);
    }
    // Charge the exchange for each generation, but check the context and
    // output limits against this request rather than against cumulative usage.
    const { tokens, output } = data;
    if ((reportTokens && !reportTokens(tokens)) || tokens > attempt.contextTokens || output > attempt.outputTokens) {
      throw new Error("Table token budget exceeded");
    }
    signal.throwIfAborted();
    return data;
  }

  const first = await generate(prompt);
  if ("result" in first) return first.result;

  const instructions = `${prompt.instructions}\n\nKeep your response concise and complete it within the output limit.`;
  // The plugin measured the first request with model, schemas and transport
  // envelope. Only the instructions and output cap change on retry. Lowering
  // the cap cannot grow its encoding, and the plugin still checks the new wire.
  const estimatedInput = first.estimatedInput + Buffer.byteLength(JSON.stringify(instructions))
    - Buffer.byteLength(JSON.stringify(prompt.instructions));
  const modelOutput = Math.min(prompt.outputTokens, contextTokens - estimatedInput);
  if (estimatedInput > inputTokens || modelOutput <= 0) {
    throw new Error("Table model context cannot fit a fresh generation");
  }
  const remaining = tokenBudget === undefined ? contextTokens : tokenBudget - first.tokens;
  const outputTokens = Math.min(modelOutput, remaining - estimatedInput);
  if (outputTokens <= 0) throw new ExchangeTokenBudgetExhausted("Exchange cannot fund a fresh Table generation");

  const retry = await generate({
    ...prompt,
    instructions,
    contextTokens: Math.min(contextTokens, remaining, inputTokens + outputTokens),
    outputTokens,
  });
  if ("result" in retry) return retry.result;
  throw new ProviderFailure("Table OpenCode generation was truncated twice", { providerCategory: "output_limit" });
}
