import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { OpenCodeClient } from "@opencode/client";
import { TemporaryProviderUnavailable } from "../activation-pause";
import type { RolePrompt, RoleResult } from "./role-protocol";
import { pluginID, roleRpc } from "./role-rpc";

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

export async function prepareRoleService({ client, location }: RoleService, signal: AbortSignal) {
  signal.throwIfAborted();
  await provision(location.directory);
  signal.throwIfAborted();
  // 2.5.1 publishes the inventory atomically, but plugin.list on a cold
  // Location returns [] before that first activation finishes. Even the
  // two guarded builtins are absent then. Never retry a populated inventory.
  const ready = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  let listing = await client.plugin.list({ location }, { signal: ready });
  for (let ms = 10; !listing.data.length; ms = Math.min(ms * 2, 250)) {
    await delay(ms, undefined, { signal: ready });
    listing = await client.plugin.list({ location }, { signal: ready });
  }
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
  service: RoleService, prompt: RolePrompt, signal: AbortSignal, reportTokens?: (tokens: number) => boolean,
): Promise<RoleResult> {
  const { client, location } = service;
  await prepareRoleService(service, signal);
  signal.throwIfAborted();
  const rpc = client.rpc(roleRpc);
  const nonce = crypto.randomUUID();
  const raw = await rpc.activate({ nonce, prompt: { ...prompt, grants: [...prompt.grants] } }, { location, signal })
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
  if ("failure" in response.data) throw new TemporaryProviderUnavailable();
  const { result, tokens, output } = response.data;
  if ((reportTokens && !reportTokens(tokens)) || tokens > prompt.contextTokens || output > prompt.outputTokens) {
    throw new Error("Table token budget exceeded");
  }
  return result;
}
