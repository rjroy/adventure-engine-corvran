import { constants } from "node:fs";
import { mkdtemp, open, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { OpenCode, type ModelInfo, type OpenCodeClient } from "@opencode/client";
import { fallback as registrationPath, Service, type Endpoint, type Info } from "@opencode/client/service";
import { z } from "zod";
import { defaultRoleOutputTokens } from "../agents/opencode";
import { nativeModel } from "../agents/role-rpc";
import { prepareRoleService, RoleInventoryTimeout } from "../agents/role-service";
import { inside, LaunchError } from "./config";

const repo = resolve(import.meta.dir, "../../../..");
const serviceHelp = "Start OpenCode, sign in if needed, and leave it running before retrying ./play.";
const modelHelp = "Sign in to your subscription in OpenCode and select an enabled chat model that supports tools, then retry ./play.";
const selectionHelp = "Check TABLE_MODEL against OpenCode's catalog. Use the provider/model ID of an enabled chat model"
  + " that supports tools and has a signed-in subscription. Restart the Table if you change TABLE_MODEL.";
const serviceConnectionHelp = `The local OpenCode service is not responding or is incompatible. ${serviceHelp}`;

const registrationSchema = z.object({
  id: z.string().optional(),
  version: z.string().min(1).optional(),
  url: z.string(),
  pid: z.number().int().positive().safe(),
  password: z.string().optional(),
}) satisfies z.ZodType<Info>;

async function readRegistration(): Promise<Info> {
  const path = registrationPath();
  if (!isAbsolute(path)) {
    throw new LaunchError(`Use an absolute XDG_STATE_HOME for OpenCode. ${serviceHelp}`);
  }
  // Client 2.5.1 exports the registration path and format, but does not
  // expose its file reader; Service.discover would probe before validation.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0
      || stat.size === 0 || stat.size > 64 * 1024) {
      throw new LaunchError(`Invalid OpenCode service registration. ${serviceHelp}`);
    }
    return registrationSchema.parse(JSON.parse(await file.readFile("utf8")));
  } finally {
    await file.close();
  }
}

async function connect(signal: AbortSignal): Promise<OpenCodeClient> {
  let registration: Info;
  try {
    registration = await readRegistration();
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    // Do not surface paths, malformed registration contents or passwords.
    throw new LaunchError(`Could not discover the local OpenCode service. ${serviceHelp}`);
  }
  const { url, password, pid, version } = registration;
  // Require the literal address and an explicit port before URL normalization
  // can turn aliases or alternate IP spellings into a loopback hostname.
  if (url !== url.trim() || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/.test(url) || !URL.canParse(url)) {
    throw new LaunchError(`OpenCode must advertise a literal loopback HTTP address with a port. ${serviceHelp}`);
  }
  const origin = new URL(url).origin;
  const endpoint: Endpoint = {
    url: origin,
    auth: password === undefined ? undefined : { type: "basic", username: "opencode", password },
  };
  function checkTarget(input: Parameters<typeof fetch>[0]) {
    const target = new URL(input instanceof Request ? input.url : input);
    if (target.origin !== origin || target.username || target.password) {
      throw new Error("OpenCode request left the registered service origin");
    }
  }
  const client = OpenCode.make({
    baseUrl: origin,
    headers: Service.headers(endpoint),
    fetch: Object.assign(
      (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        checkTarget(input);
        return fetch(input, { ...init, redirect: "error", proxy: false });
      },
      {
        preconnect: (...args: Parameters<typeof fetch.preconnect>) => {
          checkTarget(args[0]);
          fetch.preconnect(...args);
        },
      },
    ),
  });
  try {
    const request = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
    request.throwIfAborted();
    const info = await client.server.info({ signal: request });
    request.throwIfAborted();
    if (info.pid === pid && typeof info.version === "string" && info.version
      && (version === undefined || info.version === version)) return client;
  } catch {
    signal.throwIfAborted();
    // Discard transport errors: they can include the URL or response body.
  }
  throw new LaunchError(serviceConnectionHelp);
}

export type ProviderPurpose = "gameplay" | "session-zero";

function modelBudget({ limit }: ModelInfo, system: string, purpose: ProviderPurpose, help: string) {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!limit || !positive(limit.context) || !positive(limit.output) || (limit.input !== undefined && !positive(limit.input))) {
    throw new LaunchError(`The OpenCode model has invalid token limits. ${help}`);
  }
  const contextTokens = limit.context;
  const inputTokens = limit.input ?? contextTokens;
  // This is a ceiling, not a fixed reservation. Gameplay and Session Zero
  // choose how much to request after measuring the input for each generation.
  const outputTokens = Math.min(purpose === "session-zero" ? 4_096 : 8_192, limit.output, contextTokens - 1);
  const minimumOutput = Math.min(defaultRoleOutputTokens, outputTokens);
  if (Math.min(inputTokens, contextTokens - minimumOutput) <= 768
    || (system === "apocrypha" && Math.min(contextTokens, inputTokens + outputTokens) < 32_768)) {
    throw new LaunchError(
      `The OpenCode model has too little context for this Table. Choose a model with a larger context window. ${help}`,
    );
  }
  return { outputTokens, contextTokens, inputTokens };
}

async function resolveModel(
  client: OpenCodeClient, location: { directory: string }, system: string, signal: AbortSignal, purpose: ProviderPurpose,
  selection: string | undefined,
) {
  const request = { signal };
  const help = selection === undefined ? modelHelp : selectionHelp;
  let model: ModelInfo | null | undefined;
  if (selection === undefined) {
    const selected = await client.model.default({ location }, request);
    if (selected.location.directory === location.directory) model = selected.data;
  } else {
    const listed = await client.model.list({ location }, request);
    if (listed.location.directory === location.directory) {
      const slash = selection.indexOf("/");
      const providerID = selection.slice(0, slash);
      const modelID = selection.slice(slash + 1);
      model = listed.data.find((entry) => entry.providerID === providerID && entry.id === modelID);
    }
  }
  const id = model && `${model.providerID}/${model.id}`;
  if (!model?.enabled || !id || !nativeModel.test(id)
    || !/^[\w.:-]+$/.test(model.providerID)
    || (model.type !== undefined && model.type !== "chat") || !model.capabilities?.tools) {
    throw new LaunchError(`The requested OpenCode model is unavailable or unsuitable. ${help}`);
  }
  const provider = await client.provider.get({ location, providerID: model.providerID }, request);
  if (provider.location.directory !== location.directory || provider.data.id !== model.providerID
    || provider.data.activation === "disabled" || !provider.data.integrationID) {
    throw new LaunchError(`The OpenCode model has no enabled subscription integration. ${help}`);
  }
  const integrations = await client.integration.list({ location }, request);
  // OpenCode 2.5.1 orders connections the same way it selects the active
  // one. A saved account later in the list does not power the model.
  const active = integrations.data.find(({ id }) => id === provider.data.integrationID)?.connections[0];
  if (integrations.location.directory !== location.directory || active?.type !== "credential"
    || active.method !== "oauth" || active.status !== undefined) {
    throw new LaunchError(`The model is not connected to a signed-in OpenCode subscription. ${help}`);
  }
  return { model: id, ...modelBudget(model, system, purpose, help) };
}

export async function openNativeProvider(
  root: string, system: string, signal: AbortSignal, purpose: ProviderPurpose = "gameplay",
  selection?: string,
) {
  signal.throwIfAborted();
  const client = await connect(signal);
  signal.throwIfAborted();
  const checkout = await realpath(repo);
  const adventure = await realpath(root);
  const directory = await mkdtemp(join(await realpath("/tmp"), "corvran-opencode-role-"));
  const location = { directory };
  let contacted = false;
  async function close() {
    try {
      if (contacted) {
        await client.debug.location.evict({ location }, { signal: AbortSignal.timeout(1_000) });
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  try {
    if (inside(checkout, directory) || inside(adventure, directory)) {
      throw new LaunchError("The OpenCode role Location must be separate from this checkout and adventure data");
    }
    const deadline = AbortSignal.timeout(25_000);
    const request = AbortSignal.any([signal, deadline]);
    const service = { client, location };
    contacted = true;
    await prepareRoleService(service, request).catch((error: unknown) => {
      if (error instanceof RoleInventoryTimeout || (deadline.aborted && request.reason === deadline.reason)) {
        throw new LaunchError("Timed out waiting for the isolated Table role plugin in OpenCode.");
      }
      throw new LaunchError(
        "Could not load the isolated Table role plugin in OpenCode. Use a compatible OpenCode 2.5.1 service and rerun ./setup.",
      );
    });
    const model = await resolveModel(client, location, system, request, purpose, selection);
    console.log("[table-daemon] OpenCode role plugin and subscription model ready");
    return { provider: { ...model, service }, close };
  } catch (error) {
    await close().catch(() => console.error("[table-daemon] Could not close the OpenCode role Location"));
    if (error instanceof LaunchError) throw error;
    const help = selection === undefined ? modelHelp : selectionHelp;
    throw new LaunchError(`Could not resolve the model from the local OpenCode service. ${help}`);
  }
}
