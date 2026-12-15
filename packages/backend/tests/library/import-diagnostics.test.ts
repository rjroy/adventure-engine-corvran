import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { format } from "node:util";
import { spyOn, test } from "bun:test";
import { LibraryAdventureSchema, LibraryIndexSchema, type LibraryCommand } from "@corvran/shared";
import { z } from "zod";
import type { OpenCodeProvider } from "../../src/agents/opencode";
import { openCatalog } from "../../src/library/catalog";
import { toolCompletion, wireRequest } from "../game/provider-fixture";

const origin = "http://127.0.0.1:3000";
const contextTokens = 32_768;
const outputTokens = 512;
const apiKey = "fixture-secret-api-key-681";
const baseURL = "https://private-provider-681.invalid/v1";
const title = "Private import title 681";
const character = "Private import character 681";
const artStyle = "Private import art style 681";
const owner = "private-sheet-filename-681";
const exactSlug = "private-small-import-681";
const migrationSlug = "private-large-import-681";
const sheet = "PRIVATE_SHEET_681";
const world = "PRIVATE_WORLD_681";
const journal = "PRIVATE_JOURNAL_681";
const history = "PRIVATE_HISTORY_681";
const briefing = "PRIVATE_MIGRATION_BRIEFING_681";
const rejection = "PRIVATE_UPSTREAM_RESPONSE_681";
const abortReason = "PRIVATE_REQUEST_ABORT_REASON_681";

async function writeStory(root: string, slug: string, large: boolean) {
  const characterIndex = `# ${slug}\n\n[Sheet](characters/${owner}.md)\n`;
  const sheetDocument = `# Sheet\n\n${sheet} in the café.\n`;
  const worldDocument = `# World\n\n${world} near the café.\n`;
  const journalDocument = `# Journal\n\n${journal} from the café.\n`;
  const historyDocument = `# Transcript\n\n${history}\n${"The café is still open.\n".repeat(3_500)}`;
  const sources = {
    "character.md": characterIndex,
    [`characters/${owner}.md`]: sheetDocument,
    "world.md": worldDocument,
    ...(large ? { "history.md": historyDocument } : {}),
  };
  for (const [name, text] of Object.entries({ ...sources, [`characters/${owner}/journal.md`]: journalDocument })) {
    const path = join(root, slug, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode: 0o600 });
  }
  return {
    sourceCount: Object.keys(sources).length,
    sourceBytes: Object.values(sources).reduce((total, text) => total + Buffer.byteLength(text), 0),
    journalCount: 1, journalBytes: Buffer.byteLength(journalDocument),
  };
}

const prefix = "library.import.";
const recordSchema = z.object({
  event: z.string().startsWith(prefix),
  importId: z.string().min(1),
  stage: z.string().min(1),
  elapsedMs: z.number().finite().nonnegative(),
}).passthrough();

function readEvents(logs: string[], privateValues: readonly string[]) {
  for (const log of logs) {
    for (const value of privateValues) assert.ok(!log.includes(value), "Import logs exposed a fixture private value");
  }
  const events = logs.filter((log) => log.includes(prefix)).map((log) =>
    recordSchema.parse(JSON.parse(log.slice(log.indexOf("{")))));
  const first = events[0];
  assert.ok(first, "Import attempt must have structured diagnostics");
  assert.ok(events.every(({ importId }) => importId === first.importId), "Import events must share one attempt ID");
  return { events, importId: first.importId };
}

type ExpectedEvent = { event: string; stage: string } & Record<string, unknown>;

function assertTrace(events: z.infer<typeof recordSchema>[], expected: ExpectedEvent[]) {
  let previous = -1;
  for (const { event, ...fields } of expected) {
    const index = events.findIndex((record) => record.event === prefix + event && Object.entries(fields).every(
      ([key, value]) => record[key] === value,
    ));
    assert.ok(index > previous, `Missing or out-of-order import event: ${event} ${JSON.stringify(fields)}`);
    previous = index;
  }
  const outcomes = events.filter(({ event }) => ["completed", "failed", "cancelled"].some(
    (outcome) => event === prefix + outcome,
  ));
  assert.deepEqual(outcomes.map(({ event }) => event), [prefix + expected.at(-1)?.event]);
  assert.deepEqual(
    events.filter(({ event }) => event === prefix + "migration_pass").map(({ pass }) => pass),
    expected.filter(({ event }) => event === "migration_pass").map(({ pass }) => pass),
  );
}

test.skipIf(process.platform !== "linux")("Library imports log correlated safe diagnostics for provider failure, cancellation, and publication", async () => {
  const root = await mkdtemp("/tmp/opencode/corvran-import-diagnostics-");
  let catalog: Awaited<ReturnType<typeof openCatalog>> | undefined;
  try {
    const legacy = join(root, "private-legacy-root");
    const exactCounts = await writeStory(legacy, exactSlug, false);
    const migrationCounts = await writeStory(legacy, migrationSlug, true);
    const cancel = new AbortController();
    let abortOnCall = false;
    const requests: string[][] = [];
    const provider: OpenCodeProvider = {
      baseURL, model: "library", apiKey, contextTokens, outputTokens,
      async fetch(input, init) {
        const request = new Request(input, init);
        const wire = wireRequest.parse(await request.json());
        requests.push(wire.tools.map(({ function: tool }) => tool.name));
        if (abortOnCall) {
          cancel.abort(new Error(abortReason));
          return toolCompletion("save_migration", { briefing });
        }
        return requests.length === 1
          ? toolCompletion("save_migration", { briefing })
          : new Response(JSON.stringify({ error: { message: `${rejection}: ${apiKey}` } }), {
            status: 400, headers: { "Content-Type": "application/json" },
          });
      },
    };
    catalog = await openCatalog({
      authority: new URL(origin).host, browserOrigin: origin, root: undefined,
      socketPath: join(root, "unused.sock"), legacySocket: join(root, "unused-legacy.sock"),
      mode: "test-provider", provider,
      library: { root, sources: [legacy], testRoot: root, hasProfileSave: false },
      game: {
        adventureID: "diagnostics-fixture", system: "d20", participants: [],
        packageDirectories: [join(import.meta.dir, "../../../../plugins/d20-system")],
      },
    }, new AbortController().signal);
    const { fetch } = catalog;
    async function readLibrary() {
      const response = await fetch(new Request(`${origin}/library`));
      assert.equal(response.status, 200);
      return LibraryIndexSchema.parse(await response.json());
    }
    const initial = await readLibrary();
    const logs: string[] = [];
    const capture = (first?: unknown, ...rest: unknown[]) => { logs.push(format(first, ...rest)); };
    const spies = [
      spyOn(console, "log").mockImplementation(capture),
      spyOn(console, "info").mockImplementation(capture),
      spyOn(console, "warn").mockImplementation(capture),
      spyOn(console, "error").mockImplementation(capture),
    ];
    async function attempt(slug: string, signal?: AbortSignal) {
      const selected = initial.legacy.find((entry) => entry.character === slug);
      assert.ok(selected);
      const command: LibraryCommand = {
        kind: "import", legacyId: selected.id, system: "d20", title, character, artStyle, artEnabled: false,
      };
      const offset = logs.length;
      const response = await fetch(new Request(`${origin}/library`, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(command), signal,
      }));
      const trace = readEvents(logs.slice(offset), [
        root, owner, exactSlug, migrationSlug, title, character, artStyle, sheet, world,
        journal, history, briefing, rejection, abortReason, baseURL, apiKey,
      ]);
      assert.notEqual(trace.importId, selected.id, "The attempt ID must not reuse the source ID");
      return { response, ...trace };
    }
    function routed(route: "exact" | "migration", counts: typeof exactCounts): ExpectedEvent[] {
      return [
        { event: "started", stage: "admission", trigger: "library-command" },
        { event: "sources_collected", stage: "sources", ...counts },
        { event: "route_selected", stage: "budget", route, contextTokens, outputTokens },
      ];
    }
    try {
      const failed = await attempt(migrationSlug);
      assert.equal(failed.response.status, 503);
      assert.deepEqual(requests, [["save_migration"], ["save_migration"]]);
      assertTrace(failed.events, [
        ...routed("migration", migrationCounts),
        { event: "migration_pass", stage: "migration", pass: 1 },
        { event: "migration_pass", stage: "migration", pass: 2 },
        {
          event: "failed", stage: "migration", reason: "provider_failure", pass: 2,
          providerCategory: "http_error", providerStatus: 400,
        },
      ]);
      assert.ok(failed.events.every(({ event }) => event !== prefix + "published"));

      abortOnCall = true;
      const cancelled = await attempt(migrationSlug, cancel.signal);
      assert.equal(cancelled.response.status, 503);
      assert.deepEqual(requests, [["save_migration"], ["save_migration"], ["save_migration"]]);
      assertTrace(cancelled.events, [
        ...routed("migration", migrationCounts),
        { event: "migration_pass", stage: "migration", pass: 1 },
        { event: "cancelled", stage: "migration", reason: "request_aborted", pass: 1 },
      ]);
      assert.ok(cancelled.events.every(({ event }) => event !== prefix + "published"));
      assert.deepEqual((await readLibrary()).adventures, initial.adventures);

      const succeeded = await attempt(exactSlug);
      assert.equal(succeeded.response.status, 200);
      const imported = LibraryAdventureSchema.parse(await succeeded.response.json());
      assertTrace(succeeded.events, [
        ...routed("exact", exactCounts),
        { event: "published", stage: "publication" },
        { event: "completed", stage: "complete" },
      ]);
      assert.equal(requests.length, 3, "Exact import must not call the provider");
      assert.deepEqual((await readLibrary()).adventures, [...initial.adventures, imported]);
      assert.equal(new Set([failed.importId, cancelled.importId, succeeded.importId]).size, 3);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  } finally {
    try {
      await catalog?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
}, 105_000);
