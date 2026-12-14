import { constants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { OpenCodeProvider } from "../agents/opencode";
import { participantId, participantInput } from "../table/protocol";

export class LaunchError extends Error {}

const localHost = new Set(["127.0.0.1", "localhost", "[::1]"]);
const pathText = z.string().min(1).refine((path) => !path.includes("\0"));
const scenario = z.object({
  adventureID: participantId.optional(),
  adventureRoot: pathText.optional(),
  system: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  world: z.string().optional(),
  participants: z.array(participantInput),
  packageDirectories: z.array(pathText).optional(),
}).strict();

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value?.trim()) throw new LaunchError(`Set ${key} explicitly`);
  return value;
}

function parseURL(value: string, setting: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new LaunchError(`${setting} is not a valid URL`);
  }
}

function readTestProvider(env: NodeJS.ProcessEnv, system: string): OpenCodeProvider {
  const baseURL = required(env, "CORVRAN_PROVIDER_BASE_URL");
  const url = parseURL(baseURL, "CORVRAN_PROVIDER_BASE_URL");
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new LaunchError("The test provider requires a loopback HTTP URL without credentials, query or fragment");
  }
  const apiKey = required(env, "CORVRAN_PROVIDER_API_KEY");
  const model = required(env, "CORVRAN_PROVIDER_MODEL");
  if (!/^[\w.:-]+(?:\/[\w.:-]+)*$/.test(model)) {
    throw new LaunchError("CORVRAN_PROVIDER_MODEL is not a valid model ID");
  }
  const contextTokens = readTokenLimit(required(env, "CORVRAN_PROVIDER_CONTEXT_TOKENS"), "CORVRAN_PROVIDER_CONTEXT_TOKENS");
  const outputTokens = readTokenLimit(env.CORVRAN_PROVIDER_OUTPUT_TOKENS ?? "512", "CORVRAN_PROVIDER_OUTPUT_TOKENS");
  if (contextTokens <= outputTokens || (system === "apocrypha" && contextTokens < 32768)) {
    throw new LaunchError("Provider context must exceed output tokens and be at least 32768 tokens for Apocrypha");
  }
  return {
    baseURL: url.href, apiKey, model, contextTokens, outputTokens,
    fetch: (input, init) => fetch(input, { ...init, redirect: "error", proxy: false }),
  };
}

function readTokenLimit(value: string, setting: string): number {
  const tokens = Number(value);
  if (!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(tokens)) {
    throw new LaunchError(`${setting} must be a positive integer`);
  }
  return tokens;
}

async function readScenario(path: string, privateOnly: boolean) {
  let input: unknown;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & (privateOnly ? 0o077 : 0o022)) !== 0
        || (privateOnly && info.nlink !== 1)) {
        throw new LaunchError("The Table config must be a regular file owned and writable only by the daemon user");
      }
      input = JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    throw new LaunchError("TABLE_CONFIG_PATH must name a readable local JSON file, not a symlink");
  }
  const parsed = scenario.safeParse(input);
  if (!parsed.success) {
    throw new LaunchError("Invalid Table config: check system, participants, adventure settings and optional package directories");
  }
  return parsed.data;
}

export function inside(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot);
}

function canonicalIfExists(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && path !== dirname(path)) {
      return join(canonicalIfExists(dirname(path)), basename(path));
    }
    throw error;
  }
}

function flag(env: NodeJS.ProcessEnv, key: string): boolean {
  if (env[key] === undefined) return false;
  if (env[key] !== "1") throw new LaunchError(`Unset ${key} or set it to 1`);
  return true;
}

function checkTestIsolation(env: NodeJS.ProcessEnv, configPath: string, root: string) {
  const dir = env.TMPDIR;
  if (!dir || !isAbsolute(dir)) throw new LaunchError("Use a private test-owned TMPDIR for the Table fixture");
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
    throw new LaunchError("Use a private test-owned TMPDIR for the Table fixture");
  }
  const testRoot = realpathSync(dir);
  const adventure = realpathSync(root);
  const dataHome = env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME : resolve(homedir(), ".local/share");
  const liveLibraries = [dataHome, resolve(homedir(), ".local/share")]
    .map((home) => canonicalIfExists(resolve(home, "corvran-table/library")));
  if (adventure === testRoot || !inside(testRoot, adventure) || !inside(testRoot, realpathSync(configPath))
    || liveLibraries.some((library) => inside(library, adventure) || inside(adventure, library))) {
    throw new LaunchError("The fixture config and save must be inside its private TMPDIR and separate from the live library");
  }
  return testRoot;
}

const checkoutAdventures = resolve(import.meta.dir, "../../../../adventures");

function readLibrary(env: NodeJS.ProcessEnv, config: string, save: string | undefined, legacyHome: string,
  test: boolean) {
  if (env.TABLE_LIBRARY_ROOT === undefined) return;
  const root = required(env, "TABLE_LIBRARY_ROOT");
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!save || root !== resolve(root) || !info?.isDirectory() || info.uid !== process.getuid?.()
    || (info.mode & 0o077) !== 0 || dirname(config) !== root || dirname(save) !== root
    || ["art", "saves", "catalog.json"].some((name) => name === basename(save) || name === basename(config))) {
    throw new LaunchError("Use a private Table library profile containing its config and a separate save directory");
  }
  const profile = realpathSync(root);
  const legacy = resolve(env.ADVENTURES_PATH || join(legacyHome, "adventures"));
  for (const path of [legacyHome, join(homedir(), ".corvran"), legacy, checkoutAdventures]) {
    const source = canonicalIfExists(path);
    if (inside(source, profile) || inside(profile, source)) {
      throw new LaunchError("The Table library must be separate from legacy adventures");
    }
  }
  const testRoot = test ? checkTestIsolation(env, config, root) : undefined;
  const sources = [checkoutAdventures];
  if (!testRoot || inside(testRoot, canonicalIfExists(legacy))) sources.push(legacy);
  // A fixture's standalone Table config is not an installed library adventure.
  return { root: profile, sources, testRoot, hasProfileSave: basename(config) === "library.json" };
}

export function allowsArtwork(testRoot: string | undefined): boolean {
  if (!testRoot) return true;
  // Synthetic providers/fixtures must not reach the user's Codex executable or login.
  const home = homedir();
  const codexHome = process.env.CODEX_HOME || join(home, ".codex");
  const path = (process.env.PATH ?? "").split(":").filter(isAbsolute).join(":");
  const cli = path && Bun.which("codex", { PATH: path });
  return Boolean(cli && [home, codexHome, cli].every((file) => inside(testRoot, canonicalIfExists(resolve(file)))));
}

export type LaunchConfig = Awaited<ReturnType<typeof readConfig>>;

export async function readConfig(env: NodeJS.ProcessEnv) {
  if (process.platform !== "linux") throw new LaunchError("The Table daemon requires Linux");
  const socketPath = required(env, "TABLE_SOCKET_PATH");
  if (!isAbsolute(socketPath) || socketPath === "/" || socketPath !== resolve(socketPath) || socketPath.includes("\0")) {
    throw new LaunchError("TABLE_SOCKET_PATH must be an absolute socket file path");
  }
  const legacyHome = resolve(env.CORVRAN_HOME || resolve(homedir(), ".corvran"));
  const legacySocket = resolve(env.DAEMON_SOCKET || resolve(legacyHome, "corvran.sock"));
  const browserOrigin = required(env, "TABLE_BROWSER_ORIGIN");
  const browser = parseURL(browserOrigin, "TABLE_BROWSER_ORIGIN");
  if (browser.origin !== browserOrigin || !localHost.has(browser.hostname)
    || !["http:", "https:"].includes(browser.protocol)) {
    throw new LaunchError("TABLE_BROWSER_ORIGIN must be an exact loopback HTTP or HTTPS origin");
  }
  const ephemeral = flag(env, "TABLE_OFFLINE");
  const fixture = flag(env, "CORVRAN_TEST_FIXTURE");
  const testProvider = flag(env, "CORVRAN_TEST_PROVIDER");
  if (Number(ephemeral) + Number(fixture) + Number(testProvider) > 1) {
    throw new LaunchError("Choose only one Table test mode");
  }
  const mode = ephemeral ? "ephemeral" : fixture ? "fixture" : testProvider ? "test-provider" : "native";
  const authority = env.TABLE_PLAYER_AUTHORITY ?? browser.host;
  const host = parseURL(`${browser.protocol}//${authority}`, "TABLE_PLAYER_AUTHORITY");
  if (authority !== host.host || !localHost.has(host.hostname)) {
    throw new LaunchError("TABLE_PLAYER_AUTHORITY must be an exact loopback HTTP authority");
  }
  if (!ephemeral && authority !== browser.host) {
    throw new LaunchError("TABLE_PLAYER_AUTHORITY must match the host from TABLE_BROWSER_ORIGIN");
  }

  const path = resolve(required(env, "TABLE_CONFIG_PATH"));
  const { adventureRoot, adventureID, packageDirectories, ...table } = await readScenario(path, env.TABLE_LIBRARY_ROOT !== undefined);
  if (ephemeral && adventureRoot !== undefined) throw new LaunchError("TABLE_OFFLINE cannot open a persistent adventure");
  if (!ephemeral && (!adventureRoot || !adventureID)) {
    throw new LaunchError("Persistent Table config must set adventureRoot and adventureID");
  }
  const root = adventureRoot === undefined ? undefined : resolve(dirname(path), adventureRoot);
  if (root !== undefined) {
    const info = lstatSync(root, { throwIfNoEntry: false });
    if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new LaunchError("adventureRoot must be an existing private directory (0700) owned by the daemon user");
    }
    const canonicalRoot = canonicalIfExists(root);
    const legacyRoots = [legacyHome, resolve(env.ADVENTURES_PATH || resolve(legacyHome, "adventures"))];
    if (legacyRoots.some((location) => {
      const canonicalLegacy = canonicalIfExists(location);
      return inside(canonicalLegacy, canonicalRoot) || inside(canonicalRoot, canonicalLegacy);
    })) throw new LaunchError("The Table adventure root must be separate from legacy data");
    if (fixture || testProvider) checkTestIsolation(env, path, root);
  }
  return {
    socketPath, legacySocket, browserOrigin, authority, root,
    library: readLibrary(env, path, root, legacyHome, fixture || testProvider),
    ...(mode === "test-provider" ? { mode, provider: readTestProvider(env, table.system) } as const : { mode } as const),
    game: {
      ...table,
      adventureID: adventureID ?? "offline-fixture",
      packageDirectories: packageDirectories?.map((directory) => resolve(dirname(path), directory)),
    },
  };
}
