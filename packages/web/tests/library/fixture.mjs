import assert from "node:assert/strict";
import { createServer } from "node:http";

export const systems = [
  { id: "apocrypha", name: "Apocrypha", description: "Hope and fear at the edge of the known world." },
  { id: "daggerheart", name: "Daggerheart", description: "A fantasy RPG where hope and fear drive the story." },
  { id: "d20", name: "d20", description: "Classic fantasy with classes, levels, and ability scores." },
];

const artOff = { enabled: false, status: "off", version: null };
export const saved = {
  id: "owl-watch", title: "Owl Watch", system: "apocrypha", character: "Nera",
  artStyle: "", lastPlayed: "2026-07-01T12:00:00.000Z", art: artOff,
};
export const createdId = "salt-road";
export const firstMessage = "An archivist follows a trail of drowned mileposts.";
export const firstReply = "The mileposts begin at a salt market.";
export const secondMessage = "Make the archivist an apprentice.";
export const secondReply = "Here is an apprentice and a place to begin.";
export const suggestion = {
  title: "The Salt Road", character: "Iona", sheet: "An apprentice with a waxed map.",
  world: "The bells under the salt market are beginning to ring.", artStyle: "Two-tone ink on linen",
};
export const unfinishedTurn = {
  message: "Iona is an apprentice with a waxed map.",
  reply: "Iona has a map, but where should it lead?",
  details: { ...suggestion, title: "", world: "", artStyle: "" },
};
export const untitledTurn = {
  message: "Start at the salt market as the bells ring.",
  reply: "Iona unfolds the map as the bells start ringing beneath the market.",
  details: { ...suggestion, title: "", artStyle: "" },
};
export const artVersion = "00000000-0000-4000-8000-000000000100";
export const playerLine = (title) => `The opening scene of ${title}.`;
export const action = "I check the first milepost.";
export const actionResult = "A small brass plate lists the names of the drowned.";
export const redrawAnswer = "I’ll redraw the current scene without changing it.";

export const layoutAdventure = {
  id: "harbor-lights", title: "Harbor Lights", system: "d20", character: "Mara",
  artStyle: "Woodcut", lastPlayed: "2026-06-01T12:00:00.000Z",
  art: { enabled: true, status: "ready", version: artVersion },
};
export const latestScene = "Beyond the harbor wall, a lantern flashes twice.";
export const layoutTranscript = [
  { id: "intro", kind: "observation", text: playerLine(layoutAdventure.title) },
  ...Array.from({ length: 24 }, (_, index) => ({
    id: `harbor-${index + 1}`, kind: "observation",
    text: `Watch ${index + 1}: Mara checks the mooring ropes and watches the tide creep up the sea wall.`,
  })),
  { id: "latest", kind: "observation", text: latestScene },
];

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Small in-memory PNG response. No files, provider, or generated art.
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(body));
}

async function bodyOf(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

function artFor(enabled) {
  return enabled ? { enabled: true, status: "pending", version: null } : artOff;
}

/** Only test-owned catalog state; requests go through the real same-origin Next proxy. */
export async function startFixture(socketPath) {
  const adventures = new Map([[saved.id, saved]]);
  const mutations = [];
  const playerRequests = [];
  const redraws = [];
  const images = [];
  const streams = new Set();
  let draft = null;
  let active;
  let opens = 0;
  let drafts = 0;
  let creations = 0;
  let failure;
  let redrawAwaitingReceipt;
  let deferActionResult;
  let heldIndexResponses;

  function requireDraft(command) {
    assert.ok(draft, "There must be a Session Zero draft");
    assert.equal(command.id, draft.id);
    assert.equal(command.revision, draft.revision);
  }

  function addAdventure(id, system, { title, character, artStyle, artEnabled }) {
    assert.ok(!adventures.has(id), "An adventure may be created only once");
    const adventure = { id, title, system, character, artStyle, lastPlayed: null, art: artFor(artEnabled) };
    adventures.set(id, adventure);
    return adventure;
  }

  function mutate(command) {
    mutations.push(command);
    switch (command.kind) {
      case "begin":
        assert.equal(draft, null, "Resuming a draft must not start a new one");
        assert.ok(systems.some(({ id }) => id === command.system));
        draft = {
          id: `draft-${++drafts}`, revision: 1, system: command.system,
          title: "", character: "", sheet: "", world: "", artStyle: "", messages: [],
        };
        return draft;
      case "chat": {
        requireDraft(command);
        assert.match(command.key, uuid);
        assert.ok(!mutations.slice(0, -1).some(({ key }) => key === command.key), "Chat keys must be unique");
        const first = draft.messages.length === 0;
        const opening = first ? command.message : draft.messages[0].text;
        const turn = opening === unfinishedTurn.message ? (first ? unfinishedTurn : untitledTurn) : {
          message: first ? firstMessage : secondMessage, reply: first ? firstReply : secondReply, details: suggestion,
        };
        assert.equal(command.message, turn.message);
        draft = {
          ...draft, ...turn.details, revision: draft.revision + 1,
          messages: [...draft.messages, { role: "user", text: command.message }, {
            role: "assistant", text: turn.reply,
          }],
        };
        return draft;
      }
      case "discard":
        requireDraft(command);
        draft = null;
        return { ok: true };
      case "create": {
        requireDraft(command);
        const number = ++creations;
        const adventure = addAdventure(number === 1 ? createdId : `${createdId}-${number}`, draft.system, command);
        draft = null;
        return adventure;
      }
      case "art": {
        const current = adventures.get(command.id);
        assert.ok(current);
        const adventure = { ...current, artStyle: command.artStyle, art: artFor(command.enabled) };
        adventures.set(adventure.id, adventure);
        return adventure;
      }
      case "open": {
        const adventure = adventures.get(command.id);
        assert.ok(adventure, "Opening must name a saved adventure");
        const selection = `00000000-0000-4000-8000-${String(++opens).padStart(12, "0")}`;
        const transcript = adventure.id === layoutAdventure.id ? [...layoutTranscript] :
          [{ id: "intro", kind: "observation", text: playerLine(adventure.title) }];
        active = {
          id: adventure.id, selection,
          snapshot: {
            version: 1, cursor: 1, character: { id: "player", name: adventure.character },
            sceneRevision: 4, floor: "human", pending: false, memory: [], transcript,
          },
        };
        return { adventure, selection };
      }
      default:
        throw new Error(`Unexpected library operation ${command.kind}`);
    }
  }

  function sendIndex(response) {
    json(response, 200, { adventures: [...adventures.values()], systems, draft });
  }

  function serveLibrary(url, response) {
    if (!url.search) {
      const held = heldIndexResponses;
      if (!held) return sendIndex(response);
      held.add(response);
      response.once("close", () => held.delete(response));
      return;
    }
    const id = url.searchParams.get("art");
    const version = url.searchParams.get("version");
    images.push({ id, version });
    const art = adventures.get(id)?.art;
    assert.ok(art?.enabled && art.version, "An unverified background must not be fetched");
    assert.equal(art.version, version);
    response.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
    response.end(pixel);
  }

  function emit({ selection, snapshot }, event) {
    const cursor = ++snapshot.cursor;
    for (const stream of streams) {
      if (stream.selection !== selection) continue;
      stream.response.write(`id: ${cursor}\nevent: player\ndata: ${JSON.stringify({
        version: 1, cursor, ...event,
      })}\n\n`);
    }
  }

  function deliver(table, delivery) {
    table.snapshot.transcript.push(delivery);
    emit(table, { kind: "delivery", delivery });
  }

  function setPlayerState(table, updates) {
    Object.assign(table.snapshot, updates);
    const { character, sceneRevision, floor, pending, memory, pauseReason, canSkipNarration, narrationId } = table.snapshot;
    emit(table, { kind: "state", state: {
      character, sceneRevision, floor, pending, memory, pauseReason, canSkipNarration, narrationId,
    } });
  }

  async function servePlayer(request, response, url) {
    const adventure = url.searchParams.get("adventure");
    const selection = url.searchParams.get("selection");
    if (!active || active.id !== adventure || active.selection !== selection) {
      return json(response, 409, {
        version: 1, error: { code: "command_conflict", message: "Open the adventure again from the library." },
      });
    }

    const after = url.searchParams.get("after");
    const path = url.pathname;
    const snapshot = active.snapshot;
    playerRequests.push({ path, adventure, selection, after });
    if (path === "/player/snapshot" && request.method === "GET") {
      assert.equal(after, null);
      return json(response, 200, snapshot);
    }
    if (path === "/player/events" && request.method === "GET") {
      assert.equal(after, String(snapshot.cursor), "The event feed must retain the snapshot cursor");
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      response.write(": fixture ready\n\n");
      const stream = { response, selection };
      streams.add(stream);
      response.once("close", () => streams.delete(stream));
      return;
    }
    if (path === "/player/commands" && request.method === "POST") {
      assert.equal(after, null);
      const command = await bodyOf(request);
      assert.equal(command.expectedRevision, snapshot.sceneRevision);
      assert.match(command.key, uuid);
      if (command.intent.kind === "ask_gm") {
        assert.equal(command.intent.source, "redraw", "Artwork commands must be marked as redraws");
        const art = adventures.get(adventure).art;
        assert.ok(art.enabled && art.status !== "pending", "Redraw requires enabled art with no pending job");
        assert.equal(redrawAwaitingReceipt, undefined, "Only one redraw may be submitted at a time");
        redraws.push({ adventure, selection, ...command });
        redrawAwaitingReceipt = { response, command, table: active };
        return; // The test releases the receipt after checking the sending state.
      }
      assert.deepEqual(command.intent, { kind: "perform_action", text: action });
      const entry = adventures.get(adventure);
      const advancesScene = entry.art.status === "ready";
      const table = active;
      const requestId = command.key;
      json(response, 202, { version: 1, key: command.key, status: "accepted", requestId });
      if (advancesScene) {
        setPlayerState(table, { floor: "table", pending: true });
      }
      deliver(table, { id: `action-${command.key}`, kind: "perform_action", request: requestId, text: command.intent.text });
      const finish = () => {
        if (advancesScene) adventures.set(adventure, { ...entry, art: { ...entry.art, status: "pending" } });
        deliver(table, { id: "result", kind: "observation", request: requestId, text: actionResult });
        if (advancesScene) {
          setPlayerState(table, { floor: "human", pending: false, sceneRevision: snapshot.sceneRevision + 1 });
        }
      };
      if (deferActionResult) {
        deferActionResult(finish);
      } else {
        finish();
      }
      return;
    }
    throw new Error(`Unexpected player request: ${request.method} ${path}`);
  }

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://fixture.invalid");
      if (url.pathname === "/library") {
        if (request.method === "GET") return serveLibrary(url, response);
        if (request.method === "POST") return json(response, 200, mutate(await bodyOf(request)));
      }
      if (url.pathname.startsWith("/player/")) return await servePlayer(request, response, url);
      throw new Error(`Unexpected fixture request: ${request.method} ${url.pathname}`);
    } catch (error) {
      failure ??= error;
      if (response.headersSent) response.destroy();
      else json(response, 500, { error: "Fixture contract mismatch." });
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    mutations,
    playerRequests,
    redraws,
    images,
    get selection() { return active?.selection; },
    addLayoutAdventure() {
      adventures.set(layoutAdventure.id, layoutAdventure);
    },
    pauseForNarration() {
      assert.equal(active?.id, layoutAdventure.id, "The layout adventure must be open before pausing narration");
      setPlayerState(active, {
        floor: "paused", pending: true, pauseReason: "Scene narration is paused.",
        canSkipNarration: true, narrationId: "00000000-0000-4000-8000-000000000101",
      });
    },
    recordLastPlayed(id, lastPlayed) {
      const adventure = adventures.get(id);
      assert.ok(adventure, "Only saved adventures have a last-played time");
      adventures.set(id, { ...adventure, lastPlayed });
    },
    finishArt(id) {
      const adventure = adventures.get(id);
      assert.equal(adventure?.art.status, "pending");
      adventures.set(id, { ...adventure, art: { enabled: true, status: "ready", version: artVersion } });
    },
    holdLibraryIndex() {
      assert.equal(heldIndexResponses, undefined, "Library index responses are already held");
      const held = new Set();
      heldIndexResponses = held;
      return () => {
        heldIndexResponses = undefined;
        for (const response of held) sendIndex(response);
      };
    },
    holdActionResult() {
      assert.equal(deferActionResult, undefined, "An action result is already held");
      let result;
      deferActionResult = (finish) => { result = finish; };
      return () => {
        deferActionResult = undefined;
        const finish = result;
        result = undefined;
        finish?.();
      };
    },
    acceptRedraw() {
      assert.ok(redrawAwaitingReceipt, "There must be a redraw awaiting its receipt");
      const { response, command, table } = redrawAwaitingReceipt;
      redrawAwaitingReceipt = undefined;
      const adventure = adventures.get(table.id);
      adventures.set(table.id, { ...adventure, art: { ...adventure.art, status: "pending" } });
      json(response, 202, { version: 1, key: command.key, status: "accepted", requestId: command.key });
      deliver(table, { id: command.key, kind: "answer", request: command.key, text: redrawAnswer });
    },
    failRedraw(id) {
      const adventure = adventures.get(id);
      assert.equal(adventure?.art.status, "pending");
      assert.ok(adventure.art.version, "A redraw replaces an existing background in this test");
      adventures.set(id, { ...adventure, art: { ...adventure.art, status: "failed" } });
    },
    check() { if (failure) throw failure; },
    async close() {
      const closed = new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}
