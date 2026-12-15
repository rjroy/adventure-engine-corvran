import assert from "node:assert/strict";
import { once } from "node:events";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spyOn, test } from "bun:test";
import type { LibraryAdventure, LibraryCommand } from "@corvran/shared";
import { POST } from "../app/api/library/route";
import { changeLibrary, readLibrary } from "../app/library/service";

const origin = "http://127.0.0.1:3030";
const writeDeadline = 90_000;
const discard: LibraryCommand = { kind: "discard", id: "private-fixture-draft", revision: 0 };
const acknowledgement = { parse: (value: unknown) => value };

test("the browser reads an index of saved adventures, a draft, and systems", async () => {
  const adventure: LibraryAdventure = {
    id: "saved-ruins", title: "Ruins", character: "Scout", system: "d20", artStyle: "",
    lastPlayed: null, art: { enabled: false, status: "off", version: null },
  };
  const index = {
    adventures: [adventure],
    draft: {
      id: "draft-ruins", revision: 1, system: "d20",
      title: "", character: "", sheet: "", world: "", artStyle: "", messages: [],
    },
    systems: [{ id: "d20", name: "d20", description: "Fantasy adventures." }],
  };
  const fetch = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(index));
  try {
    assert.deepEqual(await readLibrary(new AbortController().signal), index);
  } finally {
    fetch.mockRestore();
  }
});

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

test("the browser bounds library writes by a deadline and propagates caller cancellation", async () => {
  const clock = deadlineClock();
  const reply = Promise.withResolvers<Response>();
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
    const pending = changeLibrary(discard, acknowledgement, new AbortController().signal);
    const signal = fetch.mock.calls.at(-1)?.[1]?.signal;
    assert.ok(signal);
    assert.deepEqual(clock.durations(), [writeDeadline]);
    clock.advance(writeDeadline - 1);
    assert.equal(signal.aborted, false);
    clock.advance(1);
    assert.equal(signal.aborted, true);
    await assert.rejects(pending, { status: 408 });

    const caller = new AbortController();
    const cancelled = changeLibrary(discard, acknowledgement, caller.signal);
    const cancelledSignal = fetch.mock.calls.at(-1)?.[1]?.signal;
    assert.ok(cancelledSignal);
    const reason = new Error("Fixture caller cancelled the write");
    caller.abort(reason);
    assert.equal(cancelledSignal.aborted, true);
    await assert.rejects(cancelled, (error: unknown) => error === reason);
  } finally {
    reply.resolve(Response.json({ ok: true }));
    fetch.mockRestore();
    clock.restore();
  }
});

// Bound fixture socket I/O. Request deadlines are driven by the fake clock.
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

test.skipIf(process.platform !== "linux")("the proxy bounds library writes and keeps upstream errors private", async () => {
  const root = await mkdtemp(join(tmpdir(), "aec-web-"));
  const socket = join(root, "table.sock");
  const keys = ["TABLE_SOCKET_PATH", "TABLE_BROWSER_ORIGIN", "TABLE_PUBLIC_ORIGIN"] as const;
  const previous = keys.map((key) => process.env[key]);
  let incoming = Promise.withResolvers<ServerResponse>();
  const server = createServer((request, response) => {
    request.resume();
    incoming.resolve(response);
  });
  const clock = deadlineClock();
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  function request(signal?: AbortSignal) {
    return new Request(`${origin}/api/library`, {
      method: "POST", headers: {
        Host: new URL(origin).host, Origin: origin, "Content-Type": "application/json",
      },
      body: JSON.stringify(discard), signal,
    });
  }
  async function start(signal?: AbortSignal) {
    incoming = Promise.withResolvers<ServerResponse>();
    const result = POST(request(signal));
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

    const expired = await start();
    assert.deepEqual(clock.durations(), [writeDeadline]);
    clock.advance(writeDeadline);
    assert.equal((await localIO(expired.result)).status, 504);

    const caller = new AbortController();
    const cancelled = await start(caller.signal);
    const disconnected = once(cancelled.upstream, "close");
    const privateAbort = "PRIVATE_BROWSER_ABORT_REASON";
    caller.abort(new Error(privateAbort));
    const cancelledReply = await localIO(cancelled.result);
    assert.equal(cancelledReply.status, 502);
    assert.ok(!(await cancelledReply.text()).includes(privateAbort));
    await localIO(disconnected);
    assert.equal(cancelled.upstream.writableEnded, false);

    const remote = await start();
    const privateUpstream = "PRIVATE_DAEMON_ERROR_BODY";
    remote.upstream.writeHead(504, { "Content-Type": "application/json" });
    remote.upstream.end(JSON.stringify({ error: privateUpstream }));
    const remoteReply = await localIO(remote.result);
    assert.equal(remoteReply.status, 504, "Preserve the daemon's status even before the proxy deadline");
    assert.ok(!(await remoteReply.text()).includes(privateUpstream));

    process.env.TABLE_SOCKET_PATH = join(root, "missing.sock");
    const unavailable = await localIO(POST(request()));
    assert.equal(unavailable.status, 502);
    assert.ok(!(await unavailable.text()).includes(root));
    const logs = [...errors.mock.calls, ...warnings.mock.calls].map((args) => args.join(" ")).join("\n");
    for (const value of [root, discard.id, privateAbort, privateUpstream]) {
      assert.ok(!logs.includes(value), "Proxy logs must not expose private input");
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
