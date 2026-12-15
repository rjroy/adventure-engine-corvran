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
const serviceConnectionHelp = `The local OpenCode service is not responding or is incompatible. ${serviceHelp}`;

type SetupCategory =
  | "registration_missing" | "registration_unreadable" | "invalid_registration" | "invalid_service_endpoint"
  | "service_unreachable" | "service_identity_mismatch" | "incompatible_plugin" | "setup_timeout"
  | "role_location_conflict" | "unsuitable_model" | "invalid_model_limits" | "insufficient_model_context"
  | "subscription_integration_unavailable" | "missing_oauth" | "model_resolution_failed";

export class ProviderSetupError extends LaunchError {
  constructor(message: string, readonly providerCategory: SetupCategory) { super(message); }
}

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
    throw new ProviderSetupError(`Use an absolute XDG_STATE_HOME for OpenCode. ${serviceHelp}`, "invalid_registration");
  }
  // Client 2.5.1 exports the registration path and format, but does not
  // expose its file reader; Service.discover would probe before validation.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) !== 0
      || stat.size === 0 || stat.size > 64 * 1024) {
      throw new ProviderSetupError(`Invalid OpenCode service registration. ${serviceHelp}`, "invalid_registration");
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
    const category = error instanceof SyntaxError || error instanceof z.ZodError ? "invalid_registration"
      : error instanceof Error && "code" in error && error.code === "ENOENT" ? "registration_missing"
      : "registration_unreadable";
    throw new ProviderSetupError(`Could not discover the local OpenCode service. ${serviceHelp}`, category);
  }
  const { url, password, pid, version } = registration;
  // Require the literal address and an explicit port before URL normalization
  // can turn aliases or alternate IP spellings into a loopback hostname.
  if (url !== url.trim() || !/^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}\/?$/.test(url) || !URL.canParse(url)) {
    throw new ProviderSetupError(
      `OpenCode must advertise a literal loopback HTTP address with a port. ${serviceHelp}`, "invalid_service_endpoint",
    );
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
    // Transport errors can include the URL or response body.
    throw new ProviderSetupError(serviceConnectionHelp, "service_unreachable");
  }
  throw new ProviderSetupError(serviceConnectionHelp, "service_identity_mismatch");
}

export type ProviderPurpose = "gameplay" | "session-zero";

function modelBudget({ limit }: ModelInfo, system: string, purpose: ProviderPurpose) {
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
  if (!limit || !positive(limit.context) || !positive(limit.output) || (limit.input !== undefined && !positive(limit.input))) {
    throw new ProviderSetupError(`The OpenCode default model has invalid token limits. ${modelHelp}`, "invalid_model_limits");
  }
  const contextTokens = limit.context;
  const inputTokens = limit.input ?? contextTokens;
  // This is a ceiling, not a fixed reservation. Gameplay and Session Zero
  // choose how much to request after measuring the input for each generation.
  const outputTokens = Math.min(purpose === "session-zero" ? 4_096 : 8_192, limit.output, contextTokens - 1);
  const minimumOutput = Math.min(defaultRoleOutputTokens, outputTokens);
  if (Math.min(inputTokens, contextTokens - minimumOutput) <= 768
    || (system === "apocrypha" && Math.min(contextTokens, inputTokens + outputTokens) < 32_768)) {
    throw new ProviderSetupError(
      "The OpenCode default model has too little context for this Table. Select a larger default model in OpenCode.",
      "insufficient_model_context",
    );
  }
  return { outputTokens, contextTokens, inputTokens };
}

async function defaultModel(
  client: OpenCodeClient, location: { directory: string }, system: string, signal: AbortSignal, purpose: ProviderPurpose,
) {
  const request = { signal };
  const selected = await client.model.default({ location }, request);
  const model = selected.data;
  const id = model && `${model.providerID}/${model.id}`;
  if (selected.location.directory !== location.directory || !model?.enabled || !id || !nativeModel.test(id)
    || !/^[\w.:-]+$/.test(model.providerID)
    || (model.type !== undefined && model.type !== "chat") || !model.capabilities?.tools) {
    throw new ProviderSetupError(`No suitable OpenCode default model is enabled. ${modelHelp}`, "unsuitable_model");
  }
  const provider = await client.provider.get({ location, providerID: model.providerID }, request);
  if (provider.location.directory !== location.directory || provider.data.id !== model.providerID
    || provider.data.activation === "disabled" || !provider.data.integrationID) {
    throw new ProviderSetupError(
      `The OpenCode default model has no enabled subscription integration. ${modelHelp}`, "subscription_integration_unavailable",
    );
  }
  const integrations = await client.integration.list({ location }, request);
  // OpenCode 2.5.1 orders connections the same way it selects the active
  // one. A saved account later in the list does not power the default model.
  const active = integrations.data.find(({ id }) => id === provider.data.integrationID)?.connections[0];
  if (integrations.location.directory !== location.directory || active?.type !== "credential"
    || active.method !== "oauth" || active.status !== undefined) {
    throw new ProviderSetupError(
      `The default model is not connected to a signed-in OpenCode subscription. ${modelHelp}`, "missing_oauth",
    );
  }
  return { model: id, ...modelBudget(model, system, purpose) };
}

export async function openNativeProvider(
  root: string, system: string, signal: AbortSignal, purpose: ProviderPurpose = "gameplay",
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
  let setupDeadline: AbortSignal | undefined;
  try {
    if (inside(checkout, directory) || inside(adventure, directory)) {
      throw new ProviderSetupError(
        "The OpenCode role Location must be separate from this checkout and adventure data", "role_location_conflict",
      );
    }
    const deadline = setupDeadline = AbortSignal.timeout(25_000);
    const request = AbortSignal.any([signal, deadline]);
    const service = { client, location };
    contacted = true;
    await prepareRoleService(service, request).catch((error: unknown) => {
      if (error instanceof RoleInventoryTimeout || (deadline.aborted && request.reason === deadline.reason)) {
        throw new ProviderSetupError("Timed out waiting for the isolated Table role plugin in OpenCode.", "setup_timeout");
      }
      throw new ProviderSetupError(
        "Could not load the isolated Table role plugin in OpenCode. Use a compatible OpenCode 2.5.1 service and rerun ./setup.",
        "incompatible_plugin",
      );
    });
    const model = await defaultModel(client, location, system, request, purpose);
    console.log("[table-daemon] OpenCode role plugin and subscription model ready");
    return { provider: { ...model, service }, close };
  } catch (error) {
    const timedOut = setupDeadline?.aborted && !signal.aborted;
    await close().catch(() => console.error("[table-daemon] Could not close the OpenCode role Location"));
    if (error instanceof LaunchError) throw error;
    throw new ProviderSetupError(
      `Could not resolve the default model from the local OpenCode service. ${modelHelp}`,
      timedOut ? "setup_timeout" : "model_resolution_failed",
    );
  }
}
