import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

export const scene = {
  intro: "A letter lies on the table.",
  question: "Could I take it?",
  answer: "Yes. The letter is still on the table.",
  speech: "Miriam, watch the door.",
  reply: "Miriam nods.",
  action: "I take the letter.",
  consequence: "You take the letter.",
  restartPause: "The Table restarted with an answer still pending.",
  resumedAfterRestart: "Miriam keeps watch while the scene resumes.",
  budgetPause: "The Table reached its turn budget. Resume to continue.",
  offlinePause: "The Table paused again while live updates were disconnected.",
  narrationPause: "The narrator could not finish. The GM response is ready.",
  journal: "KAEL_JOURNAL_CANARY: Miriam asked me to wait.",
  note: "KAEL_NEW_JOURNAL_CANARY: Keep the seal intact.",
};

const journals = new Map([
  ["kael", [scene.journal]],
  ["hidden-caldris", ["CALDRIS_PRIVATE_BELIEF_CANARY"]],
]);
const ruleReferences = [
  { audience: "player", id: "checks", text: "The Game Master explains the stakes before you accept a check." },
  { audience: "gm", id: "GM_ONLY_REFERENCE_ID_CANARY", text: "GM_ONLY_REFERENCE_TEXT_CANARY" },
];
export const playerRules = {
  introduction: "Your character chooses what to attempt.",
  references: ruleReferences.filter(({ audience }) => audience === "player").map(({ id, text }) => ({ id, text })),
};
const gmReference = ruleReferences.find(({ audience }) => audience === "gm");
export const forbidden = ["hidden-caldris", ...journals.get("hidden-caldris"), gmReference.id, gmReference.text];

/** Test-owned player service. No shared daemon, model, or saved adventure. */
export async function startPlayerFixture(socketPath, origin, restored) {
  /** @typedef {import("../../../backend/tests/player-api/contract.ts").PlayerEvent} PlayerEvent */
  /** @typedef {import("../../../backend/tests/player-api/contract.ts").PlayerCommand} PlayerCommand */
  /** @typedef {import("../../../backend/tests/player-api/contract.ts").PlayerSnapshot} PlayerSnapshot */
  /** @type {PlayerSnapshot} */
  let snapshot = restored?.snapshot ?? {
    version: 1,
    cursor: 1,
    character: { id: "kael", name: "Kael" },
    sceneRevision: 4,
    floor: "human",
    pending: false,
    memory: [...journals.get("kael")],
    transcript: [{ id: "intro", kind: "observation", text: scene.intro }],
  };
  /** @type {PlayerEvent[]} */
  const events = restored?.events ?? [{ version: 1, cursor: 1, kind: "delivery", delivery: snapshot.transcript[0] }];
  const streams = new Set();
  const views = [];
  const requests = [];
  /** @type {PlayerCommand[]} */
  const commands = restored?.commands ?? [];
  const receipts = new Map(restored?.receipts);
  let letterTaken = restored?.letterTaken ?? false;
  let repauseOnResume = false;
  let eventsUnavailable = false;

  function sendEvent(response, event) {
    response.write(`id: ${event.cursor}\nevent: player\ndata: ${JSON.stringify(event)}\n\n`);
  }

  function publish(event) {
    const frame = { version: 1, cursor: snapshot.cursor + 1, ...event };
    snapshot = { ...snapshot, cursor: frame.cursor };
    events.push(frame);
    for (const response of streams) sendEvent(response, frame);
  }

  function updateState(update) {
    snapshot = { ...snapshot, ...update };
    const { character, sceneRevision, floor, pending, memory, pauseReason, canSkipNarration, narrationId } = snapshot;
    publish({
      kind: "state",
      state: { character, sceneRevision, floor, pending, memory, pauseReason, canSkipNarration, narrationId },
    });
  }

  function deliver(id, kind, text) {
    const delivery = { id, kind, text };
    snapshot = { ...snapshot, transcript: [...snapshot.transcript, delivery] };
    publish({ kind: "delivery", delivery });
    return snapshot.cursor;
  }

  function json(response, status, body) {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  }

  function error(response, status, code, message) {
    json(response, status, { version: 1, error: { code, message } });
  }

  async function submit(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const command = JSON.parse(Buffer.concat(chunks).toString());
    commands.push(command);
    const { key, expectedRevision, intent } = command;
    if (receipts.has(key)) return json(response, 202, receipts.get(key));
    if (expectedRevision !== snapshot.sceneRevision) {
      return error(response, 409, "command_conflict", "The scene has changed.");
    }
    const dispatch = {
      ask_gm: () => updateState({ floor: "table", pending: true }),
      say: () => deliver("reply", "observation", scene.reply),
      perform_action: () => {
        letterTaken = true;
        deliver("taken", "observation", scene.consequence);
        updateState({ sceneRevision: snapshot.sceneRevision + 1 });
      },
      remember: () => updateState({ memory: [...snapshot.memory, intent.text] }),
      recall: () => updateState({}),
      pause: () => updateState({ floor: "paused", pauseReason: "Paused by the player." }),
      resume: () => {
        const recovering = snapshot.pauseReason === scene.restartPause;
        const shouldRepause = repauseOnResume;
        if (shouldRepause) {
          repauseOnResume = false;
          eventsUnavailable = true;
          endStreams();
        }
        updateState({ floor: "human", pending: false, pauseReason: undefined });
        if (shouldRepause) updateState({ floor: "paused", pending: true, pauseReason: scene.offlinePause });
        if (recovering) deliver("resumed-after-restart", "observation", scene.resumedAfterRestart);
      },
      skip_narration: () => updateState({
        floor: "human", pending: false, pauseReason: undefined, canSkipNarration: undefined, narrationId: undefined,
      }),
    };
    if (!Object.hasOwn(dispatch, intent.kind) || typeof key !== "string" || !key) {
      return error(response, 400, "invalid_request", "Invalid fixture command.");
    }
    if (intent.kind === "skip_narration"
      && (!snapshot.canSkipNarration || intent.narrationId !== snapshot.narrationId)) {
      return error(response, 409, "command_conflict", "There is no GM response to recover.");
    }
    const receipt = { version: 1, key, status: "accepted" };
    receipts.set(key, receipt);
    json(response, 202, receipt);
    dispatch[intent.kind]();
  }

  function stream(request, response, url) {
    const lastEventId = request.headers["last-event-id"];
    const after = url.searchParams.get("after");
    const cursor = Number(lastEventId ?? after ?? "0");
    views.push({ after, lastEventId });
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    response.write("retry: 100\n\n");
    for (const event of events) {
      if (event.cursor > cursor) sendEvent(response, event);
    }
    streams.add(response);
    response.once("close", () => streams.delete(response));
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://fixture.invalid");
    const route = `${request.method} ${url.pathname}`;
    requests.push(route);
    if ((request.headers.origin && request.headers.origin !== origin)
      || (route === "POST /player/commands" && request.headers.origin !== origin)) {
      return error(response, 403, "forbidden", "Origin not allowed.");
    }
    try {
      if (route === "GET /player/snapshot") return json(response, 200, snapshot);
      if (route === "POST /player/commands") return await submit(request, response);
      if (route === "GET /player/events") {
        if (eventsUnavailable) return error(response, 500, "internal_error", "Live updates unavailable.");
        return stream(request, response, url);
      }
      return error(response, 404, "not_found", "Player route not found.");
    } catch (failure) {
      console.error("Player fixture request failed:", failure);
      if (response.headersSent) response.destroy();
      else error(response, 500, "internal_error", "Player fixture request failed.");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });

  function endStreams() {
    for (const response of streams) response.end();
    streams.clear();
  }

  return {
    inspect: () => ({ commands, requests, views, cursor: snapshot.cursor, letterTaken }),
    checkpoint: () => ({ snapshot, events, commands, receipts: [...receipts], letterTaken }),
    answer: () => deliver("answer", "answer", scene.answer),
    pause: (pauseReason) => updateState({ floor: "paused", pending: true, pauseReason }),
    pauseForNarration() {
      const narrationId = randomUUID();
      updateState({
        floor: "paused", pending: true, pauseReason: scene.narrationPause, canSkipNarration: true, narrationId,
      });
      return narrationId;
    },
    repauseNextResume() { repauseOnResume = true; },
    enableEvents() { eventsUnavailable = false; },
    offerRules() { snapshot = { ...snapshot, rules: playerRules }; },
    detach: endStreams,
    async close() {
      endStreams();
      const closed = new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      await closed;
    },
  };
}
