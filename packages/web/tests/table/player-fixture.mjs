import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

export const scene = {
  intro: "A letter lies on the table.",
  question: "Could I take **the letter**?",
  answer: "Yes. The letter is still on the table.",
  speech: "Miriam, watch [the door](/door).",
  reply: "Miriam nods.",
  action: "I take the letter marked ![seal](/seal.png).",
  consequence: "You take the letter.",
  waited: "Miriam listens at the door while you wait.",
  continued: "Footsteps pass the door and fade.",
  restartPause: "The Table restarted with an answer still pending.",
  resumedAfterRestart: "Miriam keeps watch while the scene resumes.",
  budgetPause: "The Table reached its turn budget. Resume to continue.",
  genericPause: "The Table could not finish the turn. Resume to retry.",
  transientPause: "The Table is temporarily unavailable. Wait a moment, then select Resume to retry.",
  offlinePause: "The Table paused again while live updates were disconnected.",
  narrationPause: "The narrator could not finish. The GM response is ready.",
  journal: "KAEL_JOURNAL_CANARY: Miriam asked me to wait.",
  note: "KAEL_NEW_JOURNAL_CANARY: Keep the seal intact.",
};

export const longScene = {
  history: [
    "Rain taps against the upper windows.",
    "A row of brass lamps lights the library aisle.",
    "The oak doors shut behind you.",
    "Miriam sets a candle on the reading desk.",
    "The librarian has left a folio open.",
    "An old floor plan peeks out from under the folio.",
    "The east gallery is marked in red ink.",
    "Miriam holds the floor plan close to the candle.",
    "The ink marks trace a route between the shelves.",
    "A ladder stands where the route turns.",
    "Dust lies thick on the upper rungs.",
    "A draft stirs the loose pages on the desk.",
    "One corner of the carpet lifts in the draft.",
    "Miriam folds the carpet back.",
    "The boards beneath it are cut into a square.",
    "A bronze latch sits flush with the boards.",
  ],
  passiveObservation: "Miriam brings the candle closer to the latch.",
  action: "I lift the bronze latch.",
  consequence: "The bronze latch gives way, revealing a narrow stairwell under the library floor.",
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
export async function startPlayerFixture(socketPath, origin, {
  restored, pauseAfterAct, pausedSave, longHistory = pauseAfterAct || pausedSave,
} = {}) {
  /** @typedef {import("@corvran/shared").PlayerEvent} PlayerEvent */
  /** @typedef {import("@corvran/shared").PlayerCommand} PlayerCommand */
  /** @typedef {import("@corvran/shared").PlayerSnapshot} PlayerSnapshot */
  /** @typedef {import("@corvran/shared").PlayerDelivery} PlayerDelivery */
  /** @type {PlayerSnapshot["transcript"]} */
  const history = longHistory
    ? longScene.history.map((text, index) => ({ id: `history-${index + 1}`, kind: "observation", text }))
    : [{ id: "intro", kind: "observation", text: scene.intro }];
  /** @type {PlayerSnapshot} */
  let snapshot = restored?.snapshot ?? {
    version: 1,
    cursor: history.length,
    character: { id: "kael", name: "Kael" },
    sceneRevision: 4,
    floor: "human",
    pending: false,
    memory: [...journals.get("kael")],
    transcript: history,
  };
  /** @type {PlayerEvent[]} */
  const events = restored?.events ?? history.map((delivery, index) =>
    ({ version: 1, cursor: index + 1, kind: "delivery", delivery }));
  const streams = new Set();
  const views = [];
  const requests = [];
  /** @type {PlayerCommand[]} */
  const commands = restored?.commands ?? [];
  const receipts = new Map(restored?.receipts);
  let letterTaken = restored?.letterTaken ?? false;
  let pendingActionRequest;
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

  /** @param {PlayerDelivery} delivery */
  function deliverEntry(delivery, liveRequest) {
    snapshot = { ...snapshot, transcript: [...snapshot.transcript, delivery] };
    publish({ kind: "delivery", delivery: liveRequest ? { ...delivery, request: liveRequest } : delivery });
    return snapshot.cursor;
  }

  function deliver(id, kind, text, liveRequest) {
    return deliverEntry({ id, kind, text }, liveRequest);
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
    const textIntent = intent.kind === "say" || intent.kind === "perform_action" || intent.kind === "ask_gm";
    const requestId = textIntent ? `request-${key}` : undefined;
    const dispatch = {
      ask_gm: () => updateState({ floor: "table", pending: true }),
      say: () => deliver("reply", "observation", scene.reply),
      perform_action: () => {
        if (pauseAfterAct) {
          pendingActionRequest = requestId;
          updateState({ floor: "table", pending: true });
          return;
        }
        letterTaken = true;
        deliver("taken", "observation", scene.consequence);
        updateState({ sceneRevision: snapshot.sceneRevision + 1 });
      },
      wait: () => deliver("waited", "observation", scene.waited),
      continue: () => deliver("continued", "observation", scene.continued),
      remember: () => updateState({ memory: [...snapshot.memory, intent.text] }),
      recall: () => updateState({}),
      pause: () => updateState({ floor: "paused", pauseReason: "Paused by the player." }),
      resume: () => {
        if (pausedSave) {
          // Leave the in-progress state observable until the test releases the outcome.
          updateState({ floor: "table", pending: true, pauseReason: undefined });
          return;
        }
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
    const receipt = { version: 1, key, status: "accepted", ...(requestId ? { requestId } : {}) };
    receipts.set(key, receipt);
    json(response, 202, receipt);
    if (textIntent && !(intent.kind === "ask_gm" && intent.source === "redraw")) {
      deliverEntry({
        id: `intent-${key}`, kind: intent.kind, text: intent.text, request: requestId,
        ...(intent.kind === "say" ? { speaker: snapshot.character.name } : {}),
        ...(intent.kind === "ask_gm" ? { private: true } : {}),
      });
    }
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

  if (pausedSave && !restored) {
    updateState({ floor: "paused", pending: true, pauseReason: scene.genericPause });
  }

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
    replayDelivery(id) {
      const delivery = snapshot.transcript.find((entry) => entry.id === id);
      if (!delivery) throw new Error(`Cannot replay missing delivery ${id}`);
      publish({ kind: "delivery", delivery });
      return snapshot.cursor;
    },
    finishAction() {
      if (!pendingActionRequest) throw new Error("No delayed action to finish");
      deliver("stairwell", "observation", longScene.consequence, pendingActionRequest);
      pendingActionRequest = undefined;
      updateState({
        sceneRevision: snapshot.sceneRevision + 1,
        floor: "paused",
        pending: true,
        pauseReason: scene.budgetPause,
      });
    },
    answer: () => deliver("answer", "answer", scene.answer),
    observe: () => deliver("candle", "observation", longScene.passiveObservation),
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
