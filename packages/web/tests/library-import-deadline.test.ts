import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { spyOn, test } from "bun:test";
import { LibraryAdventureSchema, type LibraryAdventure, type LibraryCommand } from "@corvran/shared";
import { POST } from "../app/api/library/route";
import { changeLibrary } from "../app/library/service";

const origin = "http://127.0.0.1:3030";
const ordinaryDeadline = 90_000;
const slowImportElapsed = 91_000;
const importIdHeader = "x-corvran-import-id";
const spoofedImportId = "82cf5628-0be8-4be6-9024-8870086e9538";
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const importCommand: LibraryCommand = {
  kind: "import", legacyId: "legacy-fixture", system: "freeform",
  title: "Ruins", character: "Scout", artEnabled: false, artStyle: "",
};
const ordinaryCommand: LibraryCommand = { kind: "discard", id: "fixture", revision: 0 };
const adventure: LibraryAdventure = {
  id: "imported-fixture", title: "Ruins", character: "Scout", system: "freeform", artStyle: "",
  lastPlayed: null, art: { enabled: false, status: "off", version: null },
};

function deadlineClock() {
  let now = 0;
  const deadlines: { at: number; controller: AbortController }[] = [];
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    deadlines.push({ at: now + ms, controller });
    return controller.signal;
  });
  return {
    advance(ms: number) {
      now += ms;
      for (const { at, controller } of deadlines) {
        if (at <= now) controller.abort(new DOMException("Fixture deadline", "TimeoutError"));
      }
    },
    durations: () => timeout.mock.calls.map(([ms]) => ms),
    restore: () => timeout.mockRestore(),
  };
}

test("browser accepts a slow import reply and still aborts ordinary and caller-cancelled writes", async () => {
  const clock = deadlineClock();
  let reply = Promise.withResolvers<Response>();
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const signal = init?.signal;
    assert.ok(signal);
    signal.throwIfAborted();
    const abort = Promise.withResolvers<never>();
    const onAbort = () => abort.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([reply.promise, abort.promise]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  });
  try {
    const waiting = new AbortController();
    const imported = changeLibrary(importCommand, LibraryAdventureSchema, waiting.signal);
    clock.advance(slowImportElapsed);
    reply.resolve(Response.json(adventure));
    assert.deepEqual(await imported, adventure);

    reply = Promise.withResolvers<Response>();
    const acknowledgement = { parse: (value: unknown) => value };
    const priorDeadlines = clock.durations().length;
    const ordinary = changeLibrary(ordinaryCommand, acknowledgement, waiting.signal);
    const ordinarySignal = fetch.mock.calls.at(-1)?.[1]?.signal;
    assert.ok(ordinarySignal);
    assert.deepEqual(clock.durations().slice(priorDeadlines), [ordinaryDeadline]);
    clock.advance(ordinaryDeadline - 1);
    assert.equal(ordinarySignal.aborted, false);
    clock.advance(1);
    assert.equal(ordinarySignal.aborted, true);
    await assert.rejects(ordinary, { status: 408 });

    const caller = new AbortController();
    const cancelled = changeLibrary(importCommand, LibraryAdventureSchema, caller.signal);
    const cancelledSignal = fetch.mock.calls.at(-1)?.[1]?.signal;
    assert.ok(cancelledSignal);
    const reason = new Error("Fixture caller cancelled import");
    caller.abort(reason);
    assert.equal(cancelledSignal.aborted, true);
    await assert.rejects(cancelled, (error: unknown) => error === reason);
  } finally {
    reply.resolve(Response.json(adventure));
    fetch.mockRestore();
    clock.restore();
  }
});

// This guard only bounds local socket I/O if forwarding or abort propagation is
// broken. The request deadlines themselves are driven exclusively by the clock.
async function localIO<T>(work: Promise<T>): Promise<T> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("Fixture socket did not respond")), 2_000);
    })]);
  } finally {
    clearTimeout(watchdog);
  }
}

test.skipIf(process.platform !== "linux")("web proxy retains library deadlines and correlates safe import diagnostics", async () => {
  const root = await mkdtemp("/tmp/opencode/corvran-web-import-");
  const socket = join(root, "table.sock");
  const keys = ["TABLE_SOCKET_PATH", "TABLE_BROWSER_ORIGIN", "TABLE_PUBLIC_ORIGIN"] as const;
  const previous = keys.map((key) => process.env[key]);
  type Forwarded = { upstream: ServerResponse; importId: string | string[] | undefined };
  let incoming = Promise.withResolvers<Forwarded>();
  const server = createServer((request, response) => {
    request.resume();
    incoming.resolve({ upstream: response, importId: request.headers[importIdHeader] });
  });
  const clock = deadlineClock();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  const rawLogs = () => [...errors.mock.calls, ...warnings.mock.calls].map((args) => args.join(" "));
  const importIds = new Set<string>();
  function request(command: LibraryCommand, signal?: AbortSignal) {
    return new Request(`${origin}/api/library`, {
      method: "POST", headers: {
        Host: new URL(origin).host, Origin: origin, "Content-Type": "application/json",
        [importIdHeader]: spoofedImportId,
      },
      body: JSON.stringify(command), signal,
    });
  }
  function freshId(value: unknown): string {
    assert.ok(typeof value === "string");
    assert.match(value, uuidV4);
    assert.notEqual(value, spoofedImportId, "Never trust an incoming correlation header");
    assert.ok(!importIds.has(value), "Each import attempt needs a fresh correlation ID");
    importIds.add(value);
    return value;
  }
  async function start(command: LibraryCommand, signal?: AbortSignal) {
    incoming = Promise.withResolvers<Forwarded>();
    const result = POST(request(command, signal));
    const { upstream, importId } = await localIO(Promise.race([incoming.promise, result.then((response) => {
      throw new Error(`Proxy replied ${response.status} before forwarding`);
    })]));
    if (command.kind !== "import") assert.equal(importId, undefined);
    return { upstream, result, id: command.kind === "import" ? freshId(importId) : undefined };
  }
  function diagnostics() {
    return rawLogs().filter((line) => line.includes("library.import.proxy_")).map((line) => {
      assert.ok(line.startsWith("[table-web] "), "Relayable diagnostics must have the table-web prefix");
      const record: unknown = JSON.parse(line.slice("[table-web] ".length));
      assert.ok(record && typeof record === "object" && "stage" in record && record.stage === "proxy");
      assert.ok("elapsedMs" in record && typeof record.elapsedMs === "number" &&
        Number.isFinite(record.elapsedMs) && record.elapsedMs >= 0);
      assert.ok("event" in record && typeof record.event === "string");
      assert.ok("importId" in record && typeof record.importId === "string");
      assert.ok("reason" in record && typeof record.reason === "string");
      return { importId: record.importId, event: record.event, reason: record.reason };
    });
  }
  function terminal(id: string | undefined, event: string, reason: string) {
    const matches = diagnostics().filter((record) => record.importId === id);
    assert.equal(matches.length, 1, `Expected one ${event} diagnostic for the forwarded ID`);
    assert.equal(matches[0].event, `library.import.${event}`);
    assert.equal(matches[0].reason, reason);
  }

  try {
    process.env.TABLE_SOCKET_PATH = socket;
    process.env.TABLE_BROWSER_ORIGIN = origin;
    delete process.env.TABLE_PUBLIC_ORIGIN;
    await localIO(once(server.listen(socket), "listening"));

    const slow = await start(importCommand);
    clock.advance(slowImportElapsed);
    slow.upstream.setHeader("Content-Type", "application/json");
    slow.upstream.end(JSON.stringify(adventure));
    const imported = await localIO(slow.result);
    assert.equal(imported.status, 200);
    assert.deepEqual(await imported.json(), adventure);
    assert.equal(imported.headers.get(importIdHeader), null, "Correlation stays on the internal hop");

    const priorDeadlines = clock.durations().length;
    const ordinary = await start(ordinaryCommand);
    assert.deepEqual(clock.durations().slice(priorDeadlines), [ordinaryDeadline]);
    clock.advance(ordinaryDeadline);
    assert.equal((await localIO(ordinary.result)).status, 504);

    const caller = new AbortController();
    const cancelled = await start(importCommand, caller.signal);
    const disconnected = once(cancelled.upstream, "close");
    const privateAbort = "PRIVATE_BROWSER_ABORT_REASON";
    caller.abort(new Error(privateAbort));
    assert.equal((await localIO(cancelled.result)).status, 502);
    await localIO(disconnected);
    assert.equal(cancelled.upstream.writableEnded, false);
    terminal(cancelled.id, "proxy_cancelled", "request_aborted");

    const beforeImportDeadline = clock.durations().length;
    const expired = await start(importCommand);
    const importDeadline = clock.durations()[beforeImportDeadline];
    assert.ok(importDeadline > slowImportElapsed);
    clock.advance(importDeadline);
    assert.equal((await localIO(expired.result)).status, 504);
    terminal(expired.id, "proxy_failed", "proxy_timeout");

    // A daemon replying after queueing may itself return 504. Unlike the local
    // timer case, this must not be diagnosed as the web proxy timing out.
    const remote = await start(importCommand);
    clock.advance(slowImportElapsed);
    const privateUpstream = "PRIVATE_DAEMON_ERROR_BODY";
    remote.upstream.writeHead(504, { "Content-Type": "application/json" });
    remote.upstream.end(JSON.stringify({ error: privateUpstream }));
    const remoteReply = await localIO(remote.result);
    assert.equal(remoteReply.status, 504);
    assert.ok(!(await remoteReply.text()).includes(privateUpstream));
    assert.ok(!diagnostics().some(({ importId, reason }) => importId === remote.id &&
      ["proxy_timeout", "request_aborted", "upstream_unavailable"].includes(reason)),
    "The remote status is not a local timeout, abort, or connection failure");

    process.env.TABLE_SOCKET_PATH = join(root, "missing.sock");
    const unavailable = await localIO(POST(request(importCommand)));
    assert.equal(unavailable.status, 502);
    const connectionFailures = diagnostics().filter(({ reason }) => reason === "upstream_unavailable");
    assert.equal(connectionFailures.length, 1);
    const failureId = freshId(connectionFailures[0].importId);
    terminal(failureId, "proxy_failed", "upstream_unavailable");
    assert.deepEqual(diagnostics().filter(({ importId }) => importId === slow.id), [], "Success is not a proxy failure");
    for (const value of [spoofedImportId, root, importCommand.title, importCommand.legacyId, privateAbort, privateUpstream]) {
      assert.ok(!rawLogs().some((line) => line.includes(value)), "Proxy logs must not expose private input");
    }
  } finally {
    errors.mockRestore();
    warnings.mockRestore();
    clock.restore();
    keys.forEach((key, i) => {
      const value = previous[i];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    try {
      if (server.listening) {
        const closed = once(server, "close");
        server.close();
        server.closeAllConnections();
        await localIO(closed);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
}, 10_000);
