import assert from "node:assert/strict";
import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  LibraryAdventureSchema, LibraryDraftSchema, LibraryIndexSchema, LibraryOpenSchema, PlayerReceiptSchema,
  PlayerSnapshotSchema,
  type LibraryCommand, type PlayerCommand,
} from "@corvran/shared";
import type { JsonValue } from "@opencode/client";
import { fallback, Service } from "@opencode/client/service";
import type { OpenCode } from "@opencode/sdk";
import { test } from "bun:test";

const tableEntry = join(import.meta.dir, "../../src/table-daemon.ts");
const checkout = join(import.meta.dir, "../../../..");
const browserOrigin = "http://127.0.0.1:3000";
const sandbox = "/usr/bin/bwrap";
const providerID = "openai";
const defaultModel = "gpt-6.2-sol";
const alternateModel = "gpt-6.2-astra";
const adventureID = "native-login-test";
const system = "d20";
const systemPackage = join(checkout, "plugins", "d20-system");
const ampleGameplayBudget = 4_096;
const setupOutputTokens = 800;
type BudgetCase = {
  title: string;
  limit: { context: number; input?: number; output: number };
  answerTokens: number;
  answerParagraphs: number;
  ample?: boolean;
  sessionZero?: boolean;
  importLegacy?: boolean;
};
const budgetCases = new Map<string, BudgetCase>([
  ["ample", {
    title: "native login allows ample gameplay output with an independent input ceiling",
    limit: { context: 32_768, input: 8_192, output: 8_192 },
    answerTokens: 2_600,
    answerParagraphs: 55,
    ample: true,
  }],
  ["limited-output", {
    title: "native login completes gameplay and Session Zero on a low-output model",
    limit: { context: 32_768, output: 900 },
    answerTokens: 700,
    answerParagraphs: 15,
    sessionZero: true,
  }],
  ["shared-context", {
    title: "native login leaves room for gameplay input when the context window is tight",
    limit: { context: 5_600, output: 8_192 },
    answerTokens: 32,
    answerParagraphs: 0,
  }],
  ["legacy-import", {
    title: "native 43 KB legacy import distinguishes setup and generation failures before a playable retry",
    limit: { context: 32_768, output: 900 },
    answerTokens: 32,
    answerParagraphs: 0,
    importLegacy: true,
  }],
]);
// These URLs are matched by the injected transport, never fetched.
const providerBase = "https://api.openai.com/v1";
const localDiscoveryProbes = new Set([
  "http://127.0.0.1:1234/api/v1/models",
  "http://127.0.0.1:11434/api/tags",
  "http://127.0.0.1:8000/health",
]);
const accessToken = "synthetic-oauth-access-canary";
const refreshToken = "synthetic-oauth-refresh-canary";
const servicePassword = "synthetic-service-password-canary";
const serviceAuth = { type: "basic", username: "opencode", password: servicePassword } as const;
const basicHeader = Service.headers({ url: browserOrigin, auth: serviceAuth })?.authorization;
const question = "Which door did the courier use?";
const shortAnswer = "The courier used the blue door.";
const legacyCharacter = "Canal Courier";
const legacySheetIndex = `# ${legacyCharacter}\n\n[Full sheet](characters/courier.md)\n`;
const legacySheetDetails = `# Courier ledger\n\n${"The café ledger lists each courier.\n".repeat(315)}HP: 7/11\n`;
const legacySheet = `${legacySheetIndex}\n\n## characters/courier.md\n\n${legacySheetDetails}`;
const legacyWorldDetails = `# Canal records\n\n${"The canal bends past a shuttered café.\n".repeat(780)}The courier used the blue door.\n`;
const legacyBriefing = "Resume at the canal gate. The courier used the blue door.";
const privateProviderMessage = "synthetic-private-provider-message";
const privateProviderRequestID = "synthetic-private-provider-request-id";
type SetupFailure = "incompatible_plugin" | "missing_oauth" | "insufficient_model_context" | "setup_timeout";
type ImportFailure = {
  importId: string;
  stage: "provider" | "migration";
  providerCategory: string;
  providerStatus?: number;
  reason?: string;
  pass?: number;
};

async function writeLegacyCanal(root: string) {
  const directory = join(root, "canal-crossing");
  for (const folder of ["characters", "locations"]) {
    await mkdir(join(directory, folder), { recursive: true, mode: 0o700 });
  }
  for (const [path, text] of [
    ["character.md", legacySheetIndex],
    ["characters/courier.md", legacySheetDetails],
    ["world.md", "# Canal Crossing\n\n[Canal records](locations/canal.md)\n"],
    ["locations/canal.md", legacyWorldDetails],
  ]) await writeFile(join(directory, path), text, { mode: 0o600 });
}
function gameplayAnswer(paragraphs: number) {
  return [shortAnswer, ...Array.from({ length: paragraphs }, (_, i) =>
    `The lockkeeper's ledger marks lantern ${i + 1} as blue, for the couriers. `
    + "Behind that door, a stair turns under the canal wall. At high water the courier waits on the landing."
  )].join("\n\n");
}
const setupMessage = "Let's plan a d20 adventure about a canal courier.";
const proposal = {
  reply: "Does this capture the world you want to play in?",
  title: "The Bellward Route",
  character: "Lark",
  sheet: "Lark carries sealed letters through the old canal locks.",
  world: "The wardens ring a bell before the last lock closes at dusk. ".repeat(25).trim(),
  artStyle: "Ink and wash",
};

function containsCredential(output: string): boolean {
  return [accessToken, refreshToken, servicePassword, basicHeader, basicHeader?.slice("Basic ".length)]
    .some((value) => value !== undefined && output.includes(value));
}

function containsPrivateProviderDetail(output: string): boolean {
  return output.includes(privateProviderMessage) || output.includes(privateProviderRequestID);
}

function safeOutput(output: string): string {
  return containsCredential(output) || containsPrivateProviderDetail(output)
    ? "[output withheld: contains a synthetic secret]" : output;
}

function assertImportDiagnostics(logs: string, expected: ImportFailure[]) {
  const prefix = "[table-daemon] ";
  const diagnostics = logs.split("\n").flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line.startsWith(prefix) ? line.slice(prefix.length) : line);
      return value && typeof value === "object" && "event" in value && value.event === "library.import.failed"
        ? [value] : [];
    } catch {
      return [];
    }
  });
  assert.equal(diagnostics.length, expected.length, `Expected one failure event per failed import:\n${safeOutput(logs)}`);
  const actual = expected.map(({ importId, stage }) => {
    const matches = diagnostics.filter((event) => "importId" in event && event.importId === importId);
    assert.equal(matches.length, 1, `Expected one failure diagnostic for import ${importId}`);
    const fields = new Map<string, unknown>(Object.entries(matches[0]));
    return {
      importId,
      stage: fields.get("stage"),
      providerCategory: fields.get("providerCategory"),
      ...(fields.has("providerStatus") && { providerStatus: fields.get("providerStatus") }),
      ...(fields.has("pass") && { pass: fields.get("pass") }),
      ...(stage === "migration" && { reason: fields.get("reason") }),
    };
  });
  assert.deepEqual(actual, expected, "Import failures must be distinguishable without raw provider details");
}

function completion(
  call: { name: "gm_turn" | "session_zero" | "save_migration"; input: object } | undefined,
  outputTokens: number,
  finishReason = call ? "tool_calls" : "length",
) {
  const envelope = { id: "fixture", object: "chat.completion.chunk", created: 0, model: defaultModel };
  const delta = call ? {
    role: "assistant",
    tool_calls: [{
      index: 0,
      id: "call_fixture",
      type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.input) },
    }],
  } : { role: "assistant", content: finishReason === "content_filter" ? privateProviderMessage : "The tool call did not fit." };
  const frames = [
    { ...envelope, choices: [{ index: 0, finish_reason: null, delta }] },
    { ...envelope, choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 20, completion_tokens: outputTokens, total_tokens: 20 + outputTokens } },
  ];
  return new Response(`${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

async function startHost(limit: BudgetCase["limit"], fetch: NonNullable<OpenCode.CreateOptions["fetch"]>) {
  const { OpenCode } = await import("@opencode/sdk");
  const model = {
    type: "chat",
    package: "@ai-sdk/openai-compatible",
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    limit,
  };
  return OpenCode.create({
    app: { version: "2.5.1" },
    database: { path: join(process.cwd(), "opencode.sqlite") },
    config: {
      claude: false,
      content: JSON.stringify({
        model: `${providerID}/${defaultModel}`,
        compaction: { auto: false, background: false },
        automations: false,
        providers: {
          [providerID]: {
            settings: { baseURL: providerBase, transport: "http" },
            models: {
              [alternateModel]: { ...model, name: "Another Model" },
              [defaultModel]: { ...model, name: "Default Model" },
            },
          },
        },
      }),
    },
    instructions: { claude: false },
    // Load the SDK's bundled metadata for the built-in OpenAI integration,
    // but never download model data.
    models: { fetch: false },
    fs: { filewatcher: false, fff: false },
    fetch,
  });
}

function serveSdk(host: OpenCode.Interface, setupFailure: () => SetupFailure | undefined) {
  // The Promise SDK embeds its transport. Expose only the routes under test,
  // and let the real SDK handle metadata and the plugin RPC rather than mock them.
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 30,
    async fetch(request) {
      if (!basicHeader || request.headers.get("authorization") !== basicHeader) {
        return new Response(null, { status: 401 });
      }
      const url = new URL(request.url);
      const directory = url.searchParams.get("location[directory]") ?? undefined;
      const location = directory === undefined ? undefined : { directory };
      const options = { signal: request.signal };
      try {
        if (request.method === "GET") {
          switch (url.pathname) {
            case "/api/info": return Response.json(await host.server.info(options));
            case "/api/model/default": {
              const selected = await host.model.default({ location }, options);
              return Response.json(setupFailure() === "insufficient_model_context" && selected.data
                ? { ...selected, data: { ...selected.data, limit: { context: 768, output: 256 } } }
                : selected);
            }
            case "/api/model": return Response.json(await host.model.list({ location }, options));
            case "/api/provider": return Response.json(await host.provider.list({ location }, options));
            case "/api/integration": {
              const integrations = await host.integration.list({ location }, options);
              return Response.json(setupFailure() === "missing_oauth" ? {
                ...integrations, data: integrations.data.map((item) => ({ ...item, connections: [] })),
              } : integrations);
            }
            case "/api/plugin": {
              // A cold inventory that stays empty must time out, unlike a
              // populated inventory that's missing the required role plugin.
              if (setupFailure() === "setup_timeout") return Response.json({ location, data: [] });
              const listing = await host.plugin.list({ location }, options);
              return Response.json(setupFailure() === "incompatible_plugin"
                ? { ...listing, data: listing.data.filter(({ id }) => id !== "corvran-role") }
                : listing);
            }
          }
          const [, api, resource, id, method] = url.pathname.split("/");
          if (api === "api" && resource === "provider" && id && !method) {
            return Response.json(await host.provider.get({ location, providerID: decodeURIComponent(id) }, options));
          }
          if (api === "api" && resource === "integration" && id && !method) {
            return Response.json(await host.integration.get({ location, integrationID: decodeURIComponent(id) }, options));
          }
        } else if (request.method === "POST") {
          const [, api, resource, id, method] = url.pathname.split("/");
          if (api === "api" && resource === "rpc" && id && method) {
            const { input } = await request.json() as { input?: JsonValue };
            return Response.json(await host.rpc.call({
              rpcID: decodeURIComponent(id), method: decodeURIComponent(method), location, input,
            }, options));
          }
        } else if (request.method === "DELETE" && url.pathname === "/api/debug/location") {
          await host.debug.location.evict({ location }, options);
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      } catch (error) {
        console.error(`Fixture SDK ${request.method} ${url.pathname} failed: ${safeOutput(String(error))}`);
        return Response.json({ _tag: "InternalError", message: "Fixture SDK request failed" }, { status: 500 });
      }
    },
  });
}

async function tableRequest(
  path: string, command?: LibraryCommand | PlayerCommand, timeout = 1_500, importId?: string,
): Promise<Response> {
  return fetch(`${browserOrigin}${path}`, {
    unix: join(process.cwd(), "table.sock"),
    method: command === undefined ? "GET" : "POST",
    headers: {
      Origin: browserOrigin, ...(command && { "Content-Type": "application/json" }),
      ...(importId && { "x-corvran-import-id": importId }),
    },
    body: command === undefined ? undefined : JSON.stringify(command),
    signal: AbortSignal.timeout(timeout),
  });
}

async function readTable(response: Response, status: number, detail = "Unexpected Table response"): Promise<unknown> {
  const body = await response.text();
  const output = body + JSON.stringify([...response.headers]);
  assert.ok(!containsCredential(output), "Table response leaked a credential");
  assert.ok(!containsPrivateProviderDetail(output), "Table response leaked private provider details");
  assert.equal(response.status, status, `${detail}: ${body}`);
  return JSON.parse(body);
}

async function signInFixture(host: OpenCode.Interface) {
  const location = { directory: process.cwd() };
  const signal = AbortSignal.timeout(10_000);
  // The SDK exposes a cold Location before its built-ins are activated.
  // Wait for the first inventory, then require the real OAuth plugin.
  let listing = await host.plugin.list({ location }, { signal });
  while (!listing.data.length) {
    await delay(25, undefined, { signal });
    listing = await host.plugin.list({ location }, { signal });
  }
  assert.ok(listing.data.some(({ id, source, state }) =>
    id === "opencode.provider.chatgpt" && source.type === "builtin" && state.status === "active"
  ), "The SDK fixture did not activate its built-in ChatGPT integration");

  // Seed the disposable SDK database directly. No login or token exchange is
  // performed, and this API is not exposed to the Table daemon.
  await host.credential.create({
    integrationID: providerID,
    activate: true,
    value: {
      type: "oauth", methodID: "chatgpt-token-sharing",
      access: accessToken, refresh: refreshToken, expires: Date.now() + 86_400_000,
      metadata: { clientID: "synthetic-client-id", scopes: ["chatgpt.tokens.use.direct"] },
    },
  }, { signal });
  const { data: integration } = await host.integration.get({ integrationID: providerID, location }, { signal });
  const active = integration.connections[0];
  assert.ok(active?.type === "credential" && active.method === "oauth" && active.status === undefined,
    "The fixture must have an active synthetic OAuth connection");
}

async function runTable({ limit, answerTokens, answerParagraphs, ample, sessionZero, importLegacy }: BudgetCase) {
  const answer = gameplayAnswer(answerParagraphs);
  const pendingAnswer = Promise.withResolvers<string>();
  let gameplayOutputBudget: number | undefined;
  let setupOutputBudget: number | undefined;
  let migrationCalls = 0;
  let setupFailure: SetupFailure | undefined;
  let migrationFailure: "rate_limit" | "quota" | "content_filter" | undefined;
  const expectedFailures: ImportFailure[] = [];
  let unexpectedTransport = false;
  await using host = await startHost(limit, async (input, init) => {
    const request = new Request(input, init);
    // Built-ins discover local providers at startup. Report them unavailable
    // without opening a connection or overriding the role Location's plugins.
    if (request.method === "GET" && localDiscoveryProbes.has(request.url)
      && !containsCredential(JSON.stringify([...request.headers]))) {
      return new Response(null, { status: 503 });
    }
    if (request.url === `${providerBase}/models` && request.method === "GET") {
      assert.ok(request.headers.get("authorization") === `Bearer ${accessToken}`, "Model lookup did not use the saved login");
      return Response.json({
        models: [alternateModel, defaultModel].map((slug) => ({ slug, visibility: "list", supported_in_api: true })),
      });
    }
    if (request.url !== `${providerBase}/chat/completions` || request.method !== "POST") {
      unexpectedTransport = true;
      throw new Error("Blocked unexpected fixture provider request");
    }
    assert.ok(request.headers.get("authorization") === `Bearer ${accessToken}`, "SDK did not use the saved login");
    const body = await request.text();
    const { model, tools, max_tokens, max_completion_tokens } = JSON.parse(body) as {
      model: string;
      tools: { function: { name: string } }[];
      max_tokens?: number;
      max_completion_tokens?: number;
    };
    assert.ok(model === defaultModel, "SDK did not use the configured default model");
    const budget = max_tokens ?? max_completion_tokens;
    assert.ok(typeof budget === "number" && Number.isSafeInteger(budget) && budget > 0,
      "Provider request did not set a positive output budget");
    assert.ok(budget <= limit.output, `Requested output (${budget}) exceeds the model ceiling (${limit.output})`);
    // The native Table budget conservatively counts request bytes, including tools.
    const inputBytes = Buffer.byteLength(body);
    assert.ok(inputBytes + budget <= limit.context, "The request did not leave room for input within the context window");
    if (limit.input !== undefined) {
      assert.ok(inputBytes <= limit.input, "The request exceeded the model's independent input ceiling");
    }
    const grants = tools.map((tool) => tool.function.name);
    if (grants.includes("save_migration")) {
      assert.ok(importLegacy, "Unexpected migration call");
      assert.deepEqual(grants, ["save_migration"]);
      migrationCalls++;
      if (migrationFailure === "content_filter") return completion(undefined, 32, "content_filter");
      if (migrationFailure) {
        const code = migrationFailure === "quota" ? "insufficient_quota" : "rate_limit_exceeded";
        return Response.json({
          error: {
            type: migrationFailure === "quota" ? "insufficient_quota" : "rate_limit_error",
            code, message: privateProviderMessage,
          },
        }, { status: 429, headers: { "x-request-id": privateProviderRequestID } });
      }
      return completion({ name: "save_migration", input: { briefing: legacyBriefing } }, 32);
    }
    if (grants.includes("session_zero")) {
      assert.deepEqual(grants, ["session_zero"]);
      assert.ok(body.includes(setupMessage), "Expected the player's Session Zero message");
      setupOutputBudget = budget;
      // A capped model cannot complete this tool call below its scripted cost.
      if (budget < setupOutputTokens) return completion(undefined, budget);
      return completion({ name: "session_zero", input: proposal }, setupOutputTokens);
    }
    assert.deepEqual(grants, ["gm_turn"]);
    assert.ok(body.includes(question), "Expected the GM's question");
    if (importLegacy) assert.ok(body.includes(legacyBriefing), "Opening turn did not receive the migrated briefing");
    gameplayOutputBudget = budget;
    if (budget < answerTokens) return completion(undefined, budget);
    return completion({
      name: "gm_turn",
      input: { calls: JSON.stringify([{ name: "answer", request: await pendingAnswer.promise, text: answer }]) },
    }, answerTokens);
  });
  await signInFixture(host);

  const server = serveSdk(host, () => setupFailure);
  try {
    const { version, pid } = await host.server.info();
    const registration = fallback();
    await mkdir(dirname(registration), { mode: 0o700, recursive: true });
    const registrationId = crypto.randomUUID();
    const register = (url: string) => writeFile(registration, JSON.stringify({
      id: registrationId, pid, version, url, password: servicePassword,
    }), { mode: 0o600 });
    await register(server.url.href);

    const daemon = Bun.spawn([process.execPath, "--no-install", "--no-env-file", tableEntry], {
      env: fixtureEnvironment(process.cwd()), stdin: "ignore", stdout: "pipe", stderr: "pipe",
      signal: AbortSignal.timeout(60_000), killSignal: "SIGKILL",
    });
    const logs = Promise.all([new Response(daemon.stdout).text(), new Response(daemon.stderr).text()])
      .then((parts) => parts.join("\n"));
    try {
      const deadline = performance.now() + 12_000;
      while (!existsSync(join(process.cwd(), "table.sock"))) {
        if (daemon.exitCode !== null || daemon.signalCode !== null) {
          throw new Error(`Table exited before serving players:\n${safeOutput(await logs)}`);
        }
        assert.ok(performance.now() < deadline, "Timed out waiting for Table startup");
        await Bun.sleep(25);
      }
      let selectedID = adventureID;
      if (importLegacy) {
        const library = LibraryIndexSchema.parse(await readTable(await tableRequest("/library"), 200));
        const source = library.legacy.find(({ character }) => character === legacyCharacter);
        assert.ok(source, "The native Library did not discover the Canal fixture");
        const command = {
          kind: "import", legacyId: source.id, title: source.title, character: source.character,
          system, artStyle: "", artEnabled: false,
        } satisfies LibraryCommand;
        const failImport = async (expected: Omit<ImportFailure, "importId">) => {
          const importId = crypto.randomUUID();
          await readTable(await tableRequest("/library", command, 35_000, importId), 503,
            `Expected import failure for ${expected.providerCategory}`);
          expectedFailures.push({ importId, ...expected });
        };
        // This isolated network namespace has no other listeners. Port 1
        // produces an actual connection failure, not an SDK response.
        await register("http://127.0.0.1:1");
        await failImport({ stage: "provider", providerCategory: "service_unreachable" });
        await register(server.url.href);
        for (const category of ["incompatible_plugin", "setup_timeout", "missing_oauth", "insufficient_model_context"] as const) {
          setupFailure = category;
          await failImport({ stage: "provider", providerCategory: category });
        }
        setupFailure = undefined;
        assert.equal(migrationCalls, 0, "Provider setup failures must not reach native generation");
        for (const category of ["rate_limit", "quota", "content_filter"] as const) {
          migrationFailure = category;
          const before = migrationCalls;
          await failImport({
            stage: "migration", reason: "provider_failure", providerCategory: category, pass: 1,
            ...(category !== "content_filter" && { providerStatus: 429 }),
          });
          assert.ok(migrationCalls > before, "The failed import must reach the native migration provider");
        }
        migrationFailure = undefined;
        const imported = LibraryAdventureSchema.parse(await readTable(await tableRequest("/library", command, 35_000), 200));
        selectedID = imported.id;
      }
      const opened = LibraryOpenSchema.parse(await readTable(await tableRequest("/library", {
        kind: "open", id: selectedID,
      }, 25_000), 200));
      const selection = new URLSearchParams({ adventure: opened.adventure.id, selection: opened.selection });
      const snapshotPath = `/player/snapshot?${selection}`;
      const before = PlayerSnapshotSchema.parse(await readTable(await tableRequest(snapshotPath), 200));
      assert.equal(before.floor, "human");
      if (importLegacy) assert.equal(before.character.sheet, legacySheet, "Migration changed the mechanical sheet");
      if (limit.input !== undefined) {
        // The request fits the shared context but cannot reach the model intact.
        const oversized = { kind: "ask_gm", text: `${question} ${"canal ".repeat(1_500).trim()}` } as const;
        await readTable(await tableRequest(`/player/commands?${selection}`, {
          key: crypto.randomUUID(), expectedRevision: before.sceneRevision, intent: oversized,
        }), 409, "An oversized mandatory input should be rejected before the GM turn");
        assert.equal(gameplayOutputBudget, undefined, "A rejected command should not reach the model");
      }
      const key = crypto.randomUUID();
      const receipt = PlayerReceiptSchema.parse(await readTable(await tableRequest(`/player/commands?${selection}`, {
        key, expectedRevision: before.sceneRevision, intent: { kind: "ask_gm", text: question },
      }), 202));
      assert.equal(receipt.key, key);
      assert.ok(receipt.requestId, "Player command did not return a pending question ID");
      pendingAnswer.resolve(receipt.requestId);

      const turnDeadline = performance.now() + 15_000;
      for (;;) {
        const snapshot = PlayerSnapshotSchema.parse(await readTable(await tableRequest(snapshotPath), 200));
        assert.notEqual(snapshot.floor, "paused", safeOutput(
          `${snapshot.pauseReason ?? "Game paused during the GM turn"} `
          + `(scripted output: ${answerTokens}; requested: ${gameplayOutputBudget ?? "none"})`,
        ));
        if (snapshot.transcript.some((delivery) =>
          delivery.kind === "answer" && delivery.request === receipt.requestId && delivery.text === answer)) break;
        assert.ok(performance.now() < turnDeadline, "Timed out waiting for the GM's answer");
        await Bun.sleep(25);
      }
      assert.ok(gameplayOutputBudget !== undefined && gameplayOutputBudget >= answerTokens);
      if (ample) {
        assert.ok(gameplayOutputBudget >= ampleGameplayBudget, "Gameplay should have ample output when the model has room");
      } else {
        assert.ok(gameplayOutputBudget < ampleGameplayBudget, "Gameplay should still work when the model cannot fit ample output");
      }

      if (sessionZero) {
        const draft = LibraryDraftSchema.parse(await readTable(await tableRequest("/library", {
          kind: "begin", system,
        }), 200));
        assert.equal(draft.system, system);
        const response = await tableRequest("/library", {
          kind: "chat", key: crypto.randomUUID(), id: draft.id, revision: draft.revision, message: setupMessage,
        }, 25_000);
        const updated = LibraryDraftSchema.parse(await readTable(response, 200,
          `Expected a complete ${setupOutputTokens}-token Session Zero proposal (requested budget: ${setupOutputBudget ?? "none"})`));
        assert.ok(setupOutputBudget !== undefined && setupOutputBudget >= setupOutputTokens,
          "Session Zero must still have room for a complete proposal");
        const { reply, ...fields } = proposal;
        assert.deepEqual(updated, {
          ...draft, ...fields, revision: draft.revision + 1,
          messages: [{ role: "user", text: setupMessage }, { role: "assistant", text: reply }],
        });
      }
    } finally {
      // Unblock a fixture call if the daemon accepted the question but the test
      // failed before releasing the scripted reply.
      pendingAnswer.resolve("no-request");
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGTERM");
      await daemon.exited;
      assert.ok(!containsCredential(await logs), "Daemon output leaked a credential");
      assert.ok(!containsPrivateProviderDetail(await logs), "Daemon output leaked private provider details");
    }
    assert.equal(daemon.exitCode, 0, safeOutput(await logs));
    if (importLegacy) assertImportDiagnostics(await logs, expectedFailures);
  } finally {
    await server.stop(true);
  }
  assert.ok(!unexpectedTransport, "OpenCode attempted an unexpected outbound request (including auth refresh)");
}

function fixtureEnvironment(cwd: string) {
  return {
    HOME: join(cwd, "home"),
    PATH: join(cwd, "bin"),
    TMPDIR: cwd,
    XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_DATA_HOME: join(cwd, "data"),
    XDG_CACHE_HOME: join(cwd, "cache"),
    XDG_STATE_HOME: join(cwd, "state"),
    XDG_RUNTIME_DIR: join(cwd, "runtime"),
    GIT_CONFIG_NOSYSTEM: "1",
    ADVENTURES_PATH: join(cwd, "legacy"),
    TABLE_SOCKET_PATH: join(cwd, "table.sock"),
    TABLE_BROWSER_ORIGIN: browserOrigin,
    TABLE_CONFIG_PATH: join(cwd, "profile", "library.json"),
    TABLE_LIBRARY_ROOT: join(cwd, "profile"),
  };
}

if (import.meta.main && process.argv[2] === "--fixture-host") {
  // The SDK can load machine-wide plugins even with private XDG roots.
  assert.equal(lstatSync("/etc/opencode", { throwIfNoEntry: false }), undefined,
    "Cannot isolate the SDK from machine-wide OpenCode configuration");
  for (const [key, expected] of Object.entries(fixtureEnvironment(process.cwd()))) {
    assert.ok(process.env[key] === expected, `Missing disposable fixture setting ${key}`);
  }
  const budgetCase = budgetCases.get(process.argv[3]);
  assert.ok(budgetCase, "Missing fixture budget case");
  await runTable(budgetCase).catch((error: unknown) => {
    console.error(safeOutput(error instanceof Error ? error.stack ?? error.message : String(error)));
    process.exitCode = 1;
  });
} else {
  const isolatedTest = test.skipIf(process.platform !== "linux" || !existsSync(sandbox)
    || lstatSync("/etc/opencode", { throwIfNoEntry: false }) !== undefined);
  for (const [caseID, { title, importLegacy }] of budgetCases) {
    isolatedTest(title, async () => {
      const cwd = await mkdtemp(join(tmpdir(), "corvran-login-"));
      try {
        const env = fixtureEnvironment(cwd);
        const adventureRoot = join(env.TABLE_LIBRARY_ROOT, "adventure");
        await mkdir(env.TABLE_LIBRARY_ROOT, { mode: 0o700 });
        await Promise.all([
          env.HOME, env.PATH, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME,
          env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR, adventureRoot,
        ].map((path) => mkdir(path, { mode: 0o700 })));
        await writeFile(env.TABLE_CONFIG_PATH, JSON.stringify({
          adventureID,
          adventureRoot,
          system,
          packageDirectories: [systemPackage],
          participants: [
            { id: "gm", name: "GM", role: "gm", controller: "agent" },
            { id: "player", name: "Player", role: "character", controller: "human" },
          ],
        }), { mode: 0o600 });
        if (importLegacy) await writeLegacyCanal(env.ADVENTURES_PATH);
        // The SDK's injected fetch handles only fixture responses. A separate
        // network namespace also rules out real egress by any other transport.
        const readOnlyPaths = [checkout, process.execPath].filter((path) => path.startsWith("/tmp/"));
        const fixture = Bun.spawn([
          sandbox, "--unshare-net", "--unshare-pid", "--die-with-parent", "--new-session",
          "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
          "--tmpfs", "/tmp",
          ...readOnlyPaths.flatMap((path) => ["--ro-bind", path, path]),
          "--bind", cwd, cwd, "--chdir", cwd, "--",
          process.execPath, "--no-install", "--no-env-file", import.meta.path, "--fixture-host", caseID,
        ], {
          cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
          signal: AbortSignal.timeout(70_000), killSignal: "SIGKILL",
        });
        const [code, stdout, stderr] = await Promise.all([
          fixture.exited, new Response(fixture.stdout).text(), new Response(fixture.stderr).text(),
        ]);
        const output = `${stdout}\n${stderr}`;
        assert.ok(!containsCredential(output), "SDK fixture output leaked a credential");
        assert.ok(!containsPrivateProviderDetail(output), "SDK fixture output leaked private provider details");
        assert.equal(code, 0, output);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }, 75_000);
  }
}
