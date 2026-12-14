import { expect, test } from "bun:test";
import { PlayerEventSchema, PlayerReceiptSchema, PlayerSnapshotSchema } from "@corvran/shared";
import type { PlayerCommand, PlayerErrorCode, PlayerEvent, PlayerReceipt, PlayerSnapshot } from "@corvran/shared";
import { createPlayerApp, type PlayerGame } from "../../src/player-api";

const browserOrigin = "http://localhost:3000";
const authority = "localhost:4312";
const snapshotPath = "/player/snapshot";
const commandsPath = "/player/commands";
const eventsPath = "/player/events";
const privateRoot = "/fixture/table-data";
const privateCanary = "CALDRIS_PRIVATE_BELIEF_CANARY";
const hiddenActor = "hidden-caldris";
const ask = {
  key: "letter-question",
  expectedRevision: 4,
  intent: { kind: "ask_gm", text: "Could I take it?" },
} satisfies PlayerCommand;

const snapshot = {
  version: 1,
  sceneRevision: 4,
  cursor: 1,
  character: { id: "kael", name: "Kael" },
  floor: "human",
  pending: false,
  memory: ["Miriam asked me to wait."],
  transcript: [{ id: "intro", kind: "observation", text: "A letter lies on the table." }],
} satisfies PlayerSnapshot;

const answer = {
  version: 1,
  cursor: 2,
  kind: "delivery",
  delivery: { id: "answer", kind: "answer", text: "You could, but Miriam would see you.", request: "question-1" },
} satisfies PlayerEvent;

const nextEvent = {
  version: 1,
  cursor: 3,
  kind: "delivery",
  delivery: { id: "look", kind: "observation", text: "Miriam looks away." },
} satisfies PlayerEvent;

const receipt = {
  version: 1,
  key: ask.key,
  status: "accepted",
  requestId: "question-1",
} satisfies PlayerReceipt;

// The fake represents the game, not the HTTP transport. It exposes only an
// already-scoped view, with opaque delivery IDs and a separate player cursor.
function playerGame() {
  const deliveries: PlayerEvent[] = [
    { version: 1, cursor: 1, kind: "delivery", delivery: snapshot.transcript[0] },
  ];
  const waiting = new Map<number, () => void>();
  const submitted: PlayerCommand[] = [];
  const cursors: number[] = [];
  const viewers = new Set<() => void>();
  const detached = Promise.withResolvers<void>();
  let views = 0;
  let pending = false;
  const game: PlayerGame = {
    snapshot() {
      views++;
      return Promise.resolve({ ...snapshot, pending, floor: pending ? "table" : "human" });
    },
    submit(command) {
      submitted.push(command);
      if (command.expectedRevision !== snapshot.sceneRevision) return Promise.resolve({ status: "conflict" });
      pending = true;
      return Promise.resolve(receipt);
    },
    async *events(after, signal) {
      cursors.push(after);
      try {
        while (!signal.aborted) {
          const event = deliveries.find(({ cursor }) => cursor > after);
          if (event) {
            after = event.cursor;
            yield event;
            continue;
          }
          const { promise, resolve } = Promise.withResolvers<void>();
          const wake = () => resolve();
          viewers.add(wake);
          signal.addEventListener("abort", wake, { once: true });
          waiting.get(after)?.();
          try {
            await promise;
          } finally {
            signal.removeEventListener("abort", wake);
            viewers.delete(wake);
          }
        }
      } finally {
        detached.resolve();
      }
    },
  };
  return {
    game, submitted, cursors, detached: detached.promise,
    get views() { return views; },
    waitForLiveCursor(cursor: number) {
      const reached = Promise.withResolvers<void>();
      waiting.set(cursor, () => {
        waiting.delete(cursor);
        reached.resolve();
      });
      return reached.promise;
    },
    publish(event: PlayerEvent) {
      deliveries.push(event);
      for (const notify of viewers) notify();
    },
  };
}

function setup(overrides: Partial<PlayerGame> = {}) {
  const fixture = playerGame();
  const app = createPlayerApp({ game: { ...fixture.game, ...overrides }, browserOrigin, authority });
  return {
    ...fixture,
    get views() { return fixture.views; },
    request: (path: string, init?: RequestInit) => app.request(`http://${authority}${path}`, init),
  };
}

function commandRequest(body: object, headers: Record<string, string> = {}): RequestInit {
  return {
    method: "POST",
    headers: { Origin: browserOrigin, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  };
}

function expectPrivateFree(text: string) {
  for (const value of [privateCanary, privateRoot, hiddenActor]) {
    expect(text).not.toContain(value);
  }
}

async function expectError(response: Response, status: number, code: PlayerErrorCode) {
  const raw = await response.text();
  expectPrivateFree(raw);
  expect(response.status).toBe(status);
  expect(response.headers.get("Content-Type")).toContain("application/json");
  const body: unknown = JSON.parse(raw);
  const message: unknown = expect.any(String);
  expect(body).toEqual({ version: 1, error: { code, message } });
}

// Read one complete SSE record at a time without waiting for the live feed
// to end. Comments/heartbeats do not count as application events.
function readSse(response: Response, onComment?: () => void) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toContain("text/event-stream");
  if (!response.body) throw new Error("Expected an SSE response body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next() {
      for (;;) {
        const boundary = /\r?\n\r?\n/.exec(buffer);
        if (boundary) {
          const raw = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          expectPrivateFree(raw);
          const lines = raw.split(/\r?\n/);
          const field = (name: string) => lines
            .filter((line) => line.startsWith(`${name}:`))
            .map((line) => line.slice(name.length + 1).replace(/^ /, ""));
          const data = field("data");
          if (data.length) {
            const payload: unknown = JSON.parse(data.join("\n"));
            return { id: field("id")[0], event: field("event")[0], data: payload };
          }
          if (lines.some((line) => line.startsWith(":"))) onComment?.();
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("Player SSE ended before delivering the expected event");
        buffer += decoder.decode(value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

test("snapshot is a versioned human view with a transcript checkpoint", async () => {
  const { request } = setup();
  const response = await request(snapshotPath, { headers: { Origin: browserOrigin } });
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toContain("application/json");
  const raw = await response.text();
  expectPrivateFree(raw);
  const body: unknown = JSON.parse(raw);
  expect(body).toEqual(snapshot);
});

test("asks as a question and acknowledges the game receipt separately from any outcome", async () => {
  const { request, submitted } = setup();
  const response = await request(commandsPath, commandRequest(ask));
  expect(response.status).toBe(202);
  expect(response.headers.get("Content-Type")).toContain("application/json");
  const accepted: unknown = await response.json();
  expect(accepted).toEqual(receipt);
  expect(submitted).toEqual([ask]);
  const refreshed = await request(snapshotPath);
  expect(refreshed.status).toBe(200);
  const refreshedSnapshot: unknown = await refreshed.json();
  expect(refreshedSnapshot).toEqual({ ...snapshot, pending: true, floor: "table" });

  await expectError(
    await request(commandsPath, commandRequest({ ...ask, expectedRevision: 3 })),
    409,
    "command_conflict",
  );
});

test("replays strictly after the player cursor, tails live, and reconnects after viewer cancellation", async () => {
  const fixture = setup();
  fixture.publish(answer);
  const first = readSse(await fixture.request(`${eventsPath}?after=${snapshot.cursor}`));
  try {
    expect(await first.next()).toEqual({ id: "2", event: "player", data: answer });
  } finally {
    await first.cancel();
  }
  await fixture.detached;

  // The automatic reconnect header supersedes the URL's original checkpoint.
  // The subscriber is opened before publication so this also tests live delivery.
  const live = fixture.waitForLiveCursor(2);
  const reconnect = readSse(await fixture.request(`${eventsPath}?after=1`, {
    headers: { "Last-Event-ID": "2", Origin: browserOrigin },
  }));
  try {
    const next = reconnect.next();
    // Race the next frame against reaching the live cursor, so replaying an
    // earlier frame produces a useful assertion instead of a readiness hang.
    const ready = await Promise.race([live.then(() => true), next.then(() => false)]);
    expect(ready).toBe(true);
    fixture.publish(nextEvent);
    expect(await next).toEqual({ id: "3", event: "player", data: nextEvent });
  } finally {
    await reconnect.cancel();
  }

  // One viewer's progress must not consume another viewer's checkpoint.
  const independent = readSse(await fixture.request(`${eventsPath}?after=1`));
  try {
    expect(await independent.next()).toEqual({ id: "2", event: "player", data: answer });
    expect(await independent.next()).toEqual({ id: "3", event: "player", data: nextEvent });
  } finally {
    await independent.cancel();
  }
  expect(fixture.cursors).toEqual([1, 2, 1]);
});

test("a feed with no checkpoint starts at the first player event", async () => {
  const fixture = setup();
  const stream = readSse(await fixture.request(eventsPath));
  try {
    expect(await stream.next()).toEqual({
      id: "1",
      event: "player",
      data: { version: 1, cursor: 1, kind: "delivery", delivery: snapshot.transcript[0] },
    });
  } finally {
    await stream.cancel();
  }
  expect(fixture.cursors).toEqual([0]);
});

test("SSE-01: an idle player feed opens promptly and survives the listener idle timeout", async () => {
  const fixture = playerGame();
  const idleTimeout = 2;
  let app: ReturnType<typeof createPlayerApp> | undefined;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout,
    fetch(request, listener) {
      app ??= createPlayerApp({ game: fixture.game, browserOrigin, authority: listener.url.host });
      return app.fetch(request);
    },
  });
  const client = new AbortController();
  const signal = AbortSignal.any([client.signal, AbortSignal.timeout(9_000)]);
  const openDeadline = setTimeout(() => client.abort(new Error("Idle player SSE did not open promptly")), 1_800);

  try {
    const url = new URL(`${eventsPath}?after=${snapshot.cursor}`, server.url);
    const response = await fetch(url, { signal }).finally(() => clearTimeout(openDeadline));
    let comments = 0;
    const stream = readSse(response, () => { comments++; });

    // There is nothing to replay at the current cursor. Publish only after
    // the connection has idled longer than the listener's timeout.
    const publish = setTimeout(() => fixture.publish(answer), idleTimeout * 1_000 + 1_500);
    try {
      expect(await stream.next()).toEqual({ id: "2", event: "player", data: answer });
      expect(comments).toBeGreaterThan(0);
      expect(fixture.cursors).toEqual([snapshot.cursor]);
    } finally {
      clearTimeout(publish);
    }
  } finally {
    clearTimeout(openDeadline);
    client.abort();
    await server.stop(true);
  }
}, 12_000);

function checkGame(difficulty?: number) {
  const activeCheck = { id: "letter-check", ...(difficulty === undefined ? {} : { difficulty }) };
  const staleCheck = "earlier-letter-check";
  const privateCheck = "caldris-secret-check";
  const internal = {
    checks: [
      { id: staleCheck, character: snapshot.character.id, status: "stale" },
      { id: privateCheck, character: hiddenActor, status: "offered", stakes: privateCanary },
    ],
  };
  const offer = {
    id: "letter-offer",
    kind: "check_offer",
    text: "Risk being seen if you reach for the letter.",
    check: activeCheck.id,
  } satisfies PlayerSnapshot["transcript"][number];
  const transcript = [...snapshot.transcript, offer];
  const state = {
    character: snapshot.character,
    sceneRevision: snapshot.sceneRevision,
    floor: snapshot.floor,
    pending: snapshot.pending,
    memory: snapshot.memory,
  };
  const response = {
    key: "decline-letter-check",
    expectedRevision: state.sceneRevision,
    intent: { kind: "check_response", id: activeCheck.id, choice: "decline" },
  } satisfies PlayerCommand;
  let offered = true;
  const offeredState = { ...state, activeCheck };
  const playerEvents = [
    { version: 1, cursor: 2, kind: "state", state: { ...offeredState, ...internal } },
    { version: 1, cursor: 3, kind: "state", state: { ...state, ...internal } },
  ] as const satisfies readonly PlayerEvent[];
  const { request } = setup({
    snapshot() {
      // Internal records deliberately accompany the projection to exercise
      // the wire schemas' allowlist, not a test-only HTTP filter.
      return Promise.resolve({
        ...snapshot,
        cursor: offered ? 2 : 3,
        transcript,
        ...(offered ? offeredState : state),
        ...internal,
      });
    },
    submit(command) {
      if (
        !offered || command.expectedRevision !== state.sceneRevision ||
        command.intent.kind !== "check_response" || command.intent.id !== activeCheck.id ||
        command.intent.choice !== "decline"
      ) {
        return Promise.resolve({ status: "conflict" });
      }
      offered = false;
      return Promise.resolve({ version: 1, key: command.key, status: "accepted" });
    },
    async *events(after) {
      for (const event of playerEvents) {
        if (event.cursor > after) yield Promise.resolve(event);
        if (offered) break;
      }
    },
  });
  return {
    snapshot: { ...snapshot, transcript },
    offeredState,
    clearedState: state,
    async refresh() {
      const result = await request(snapshotPath);
      expect(result.status).toBe(200);
      const raw = await result.text();
      expectPrivateFree(raw);
      expect(raw).not.toContain(staleCheck);
      expect(raw).not.toContain(privateCheck);
      const body: unknown = JSON.parse(raw);
      const parsed = PlayerSnapshotSchema.parse(body);
      expect(body).toEqual(parsed);
      return parsed;
    },
    async decline() {
      const result = await request(commandsPath, commandRequest(response));
      expect(result.status).toBe(202);
      expect(PlayerReceiptSchema.parse(await result.json())).toEqual({
        version: 1, key: response.key, status: "accepted",
      });
    },
    async stateAfter(cursor: number) {
      const stream = readSse(await request(`${eventsPath}?after=${cursor}`));
      try {
        const frame = await stream.next();
        const event = PlayerEventSchema.parse(frame.data);
        expect(frame).toEqual({ id: String(cursor + 1), event: "player", data: event });
        expect(JSON.stringify(frame.data)).not.toContain(staleCheck);
        expect(JSON.stringify(frame.data)).not.toContain(privateCheck);
        return event;
      } finally {
        await stream.cancel();
      }
    },
  };
}

test.each([
  ["announced", 12],
  ["undisclosed", undefined],
] as const)("refresh exposes only the unanswered human check (%s difficulty)", async (_label, difficulty) => {
  const game = checkGame(difficulty);
  expect(await game.refresh()).toEqual({ ...game.snapshot, cursor: 2, ...game.offeredState });
  await game.decline();
  // The offer stays in the transcript, but is not actionable after refresh.
  expect(await game.refresh()).toEqual({ ...game.snapshot, cursor: 3, ...game.clearedState });
});

test("player state events replay the current check and then clear it after a response", async () => {
  const game = checkGame(12);
  expect(await game.stateAfter(1)).toEqual({
    version: 1, cursor: 2, kind: "state", state: game.offeredState,
  });
  await game.decline();
  expect(await game.stateAfter(2)).toEqual({
    version: 1, cursor: 3, kind: "state", state: game.clearedState,
  });
});

test("disallowed origins and authorities are denied before reaching the game", async () => {
  const fixture = setup();
  for (const origin of ["https://foreign.example", "http://localhost:3001", "null"]) {
    await expectError(await fixture.request(snapshotPath, { headers: { Origin: origin } }), 403, "forbidden");
    await expectError(await fixture.request(eventsPath, { headers: { Origin: origin } }), 403, "forbidden");
    await expectError(await fixture.request(commandsPath, commandRequest(ask, { Origin: origin })), 403, "forbidden");
  }
  await expectError(await fixture.request(commandsPath, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ask),
  }), 403, "forbidden");
  await expectError(await fixture.request(snapshotPath, {
    headers: {
      Origin: browserOrigin,
      Host: "foreign.example",
      "X-Forwarded-Host": authority,
      Forwarded: `host="${authority}"`,
    },
  }), 403, "forbidden");
  expect(fixture.views).toBe(0);
  expect(fixture.submitted).toEqual([]);
  expect(fixture.cursors).toEqual([]);
});

test("rejects browser-selected identities, tool calls, and malformed cursors", async () => {
  const fixture = setup();
  for (const body of [
    { ...ask, actor: hiddenActor },
    { ...ask, role: "gm" },
    { ...ask, adventure: "letter" },
    { ...ask, intent: { ...ask.intent, from: hiddenActor } },
    { ...ask, intent: { kind: "read_world" } },
  ]) {
    await expectError(await fixture.request(commandsPath, commandRequest(body)), 400, "invalid_request");
  }
  await expectError(await fixture.request(`${snapshotPath}?participant=${hiddenActor}`), 400, "invalid_request");
  for (const path of [`${eventsPath}?after=1&recipient=${hiddenActor}`, `${eventsPath}?after=-1`, `${eventsPath}?after=1&after=2`]) {
    await expectError(await fixture.request(path), 400, "invalid_request");
  }
  await expectError(await fixture.request(eventsPath, {
    headers: { "Last-Event-ID": "9007199254740992" },
  }), 400, "invalid_request");
  expect(fixture.views).toBe(0);
  expect(fixture.submitted).toEqual([]);
  expect(fixture.cursors).toEqual([]);
});

test.each([
  ["GET", "/adventures/letter/history"],
  ["GET", "/adventures/letter/files"],
  ["GET", `/adventures/letter/file?path=characters%2F${hiddenActor}.md`],
  ["POST", "/adventures/letter/message"],
  ["GET", commandsPath],
  ["POST", snapshotPath],
  ["POST", eventsPath],
  ["OPTIONS", commandsPath],
] as const)("the player allowlist denies %s %s", async (method, path) => {
  const { request } = setup();
  await expectError(await request(path, { method, headers: { Origin: browserOrigin } }), 404, "not_found");
});

function privateFailure() {
  return new Error(`${privateRoot}/${hiddenActor}.md: ${privateCanary}`);
}

test("bad JSON and unexpected game errors never return paths or private details", async () => {
  const fail = () => Promise.reject(privateFailure());
  const { request } = setup({ snapshot: fail, submit: fail });
  await expectError(await request(commandsPath, {
    ...commandRequest(ask), body: `{"key":"${privateCanary}"`,
  }), 400, "invalid_request");
  await expectError(await request(snapshotPath), 500, "internal_error");
  await expectError(await request(commandsPath, commandRequest(ask)), 500, "internal_error");
});

test("an interrupted SSE source does not turn a private exception into a browser event", async () => {
  const { request } = setup({
    async *events() {
      yield Promise.resolve(answer);
      throw privateFailure();
    },
  });
  const response = await request(`${eventsPath}?after=1`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toContain("text/event-stream");
  const raw = await response.text();
  expect(raw).toContain(answer.delivery.text);
  expectPrivateFree(raw);
});
