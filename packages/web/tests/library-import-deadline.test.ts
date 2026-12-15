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

test.skipIf(process.platform !== "linux")("web proxy lets a slow import finish but retains the ordinary POST deadline and disconnects on cancellation", async () => {
  const root = await mkdtemp("/tmp/opencode/corvran-web-import-");
  const socket = join(root, "table.sock");
  const keys = ["TABLE_SOCKET_PATH", "TABLE_BROWSER_ORIGIN", "TABLE_PUBLIC_ORIGIN"] as const;
  const previous = keys.map((key) => process.env[key]);
  let incoming = Promise.withResolvers<ServerResponse>();
  const server = createServer((request, response) => {
    request.resume();
    incoming.resolve(response);
  });
  const clock = deadlineClock();
  async function start(command: LibraryCommand, signal?: AbortSignal) {
    incoming = Promise.withResolvers<ServerResponse>();
    const result = POST(new Request(`${origin}/api/library`, {
      method: "POST", headers: { Host: new URL(origin).host, Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(command), signal,
    }));
    const upstream = await localIO(Promise.race([incoming.promise, result.then((response) => {
      throw new Error(`Proxy replied ${response.status} before forwarding`);
    })]));
    return { upstream, result };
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

    const priorDeadlines = clock.durations().length;
    const ordinary = await start(ordinaryCommand);
    assert.deepEqual(clock.durations().slice(priorDeadlines), [ordinaryDeadline]);
    clock.advance(ordinaryDeadline);
    assert.equal((await localIO(ordinary.result)).status, 504);

    const caller = new AbortController();
    const cancelled = await start(importCommand, caller.signal);
    const disconnected = once(cancelled.upstream, "close");
    caller.abort();
    assert.equal((await localIO(cancelled.result)).status, 502);
    await localIO(disconnected);
    assert.equal(cancelled.upstream.writableEnded, false);
  } finally {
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
