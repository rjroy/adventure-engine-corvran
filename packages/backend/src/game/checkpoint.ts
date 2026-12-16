import type { PlayerInputDelivery } from "@corvran/shared";
import { z } from "zod";
import type { Document, Json, MarkdownEdit, Store } from "../storage";
import type { TableState } from "../table";
import type { ReplayableRead } from "../table/protocol";
import { bindPrivateMemory, findParticipant } from "../table/state";
import { humanView, updates, type PlayerUpdate } from "./player";

export interface Continuity {
  owner: string;
  text: string;
  exchanges: number;
  memories: number;
  /** An owner corrected the source journal but not this derived note. */
  outdated?: boolean;
}

/** Private scratch for the suspended scheduler head, never a Markdown note.
 * A fragment still addresses the first record after the *complete* watermark
 * (or the note itself). Its text alone must never stand in for that source. */
export interface TurnProgress {
  owner: string;
  requestId?: string;
  note?: Continuity;
  fragment?: { kind: "prior" | "record"; offset: number; text: string };
  reads: ReplayableRead[];
}

export interface GameRecord {
  version: 1;
  adventureID: string;
  cursor: number;
  state: TableState;
  controls: { key: string; kind: "pause" | "resume" }[];
  continuity: Continuity[];
  progress?: TurnProgress;
}

export function continuityAfterTurn(game: GameRecord, state: TableState, owner: string, staged?: Continuity) {
  const note = staged ?? game.continuity.find((entry) => entry.owner === owner);
  if (!note) return game.continuity;
  const before = findParticipant(game.state, owner)?.memory ?? [];
  const after = findParticipant(state, owner)?.memory ?? [];
  const other = game.continuity.filter((entry) => entry.owner !== owner);
  // A summary can mix old journal text with exchanges. Rebuild it rather
  // than replay an edited entry on top of a summary that may contradict it.
  if (before.slice(0, note.memories).some((text, index) => text !== after[index])) return other;
  return staged ? [...other, staged] : game.continuity;
}

// Only the daemon's exclusive store may supply this versioned private record.
// Markdown is owner-editable; unlike the checkpoint it is never deserialized
// as identities, grants, cursors, or scheduler state.
const checkpoint = z.custom<GameRecord>((value: unknown) =>
  value !== null && typeof value === "object" && "version" in value && value.version === 1
  && "state" in value && "adventureID" in value && "cursor" in value
  && "controls" in value && "continuity" in value);

function journal(memory: string[]) {
  return memory.join("\n\n");
}

function privateDocument(owner: string, gm: boolean): Document {
  return gm ? { kind: "gm-notes" } : { kind: "character-memory", owner, id: "continuity" };
}

function documents(game: GameRecord) {
  const entries = new Map<string, { document: Document; text: string }>();
  function add(document: Document, text: string) {
    entries.set(JSON.stringify(document), { document, text });
  }
  const { state } = game;
  add({ kind: "adventure" }, `# ${game.adventureID}\n\nSystem: ${state.system.id}\n`);
  add({ kind: "world" }, state.world);
  const roster = state.participants.map(({ participant: p }) => `- ${p.id}: ${p.name} (${p.role}, ${p.controller})`);
  add({ kind: "roster" }, `# Participants\n\n${roster.join("\n")}\n`);
  for (const { participant, memory } of state.participants) {
    const owner = participant.id;
    if (participant.role === "character") {
      add({ kind: "character-sheet", owner }, participant.sheet ?? "");
      add({ kind: "character-journal", owner }, journal(memory));
    }
    if (participant.controller === "agent" && participant.role !== "narrator") {
      const note = game.continuity.find((item) => item.owner === owner);
      add(privateDocument(owner, participant.role === "gm"), note?.text ?? "");
    }
  }
  return entries;
}

export async function loadGame(store: Store, adventureID: string, system: string, human: string) {
  const saved = await store.restoreCheckpoint();
  if (!saved) return;
  const game = checkpoint.parse(saved.state);
  if (game.adventureID !== adventureID || game.state.system.id !== system
    || !game.state.participants.some(({ participant: p }) => p.controller === "human" && p.id === human)) {
    throw new Error("Saved adventure, human or system does not match the configured game");
  }
  const before = structuredClone(game.state);
  const narration = game.state.narration;
  const needsNarrationId = narration && !narration.id;
  if (needsNarrationId) narration.id = crypto.randomUUID();
  for (const item of game.state.participants) {
    const { participant } = item;
    if (participant.role === "narrator") continue;
    const owner = participant.id;
    const gm = participant.role === "gm";
    const note = game.continuity.find((entry) => entry.owner === owner);
    const scope = gm ? { role: "gm" } as const : { role: "character", character: owner } as const;
    async function read(document: Document) {
      const text = await store.readMarkdown(document, scope);
      if (text === null) throw new Error("Missing or inaccessible game record; reconcile before reopening");
      return text;
    }
    if (gm) {
      game.state.world = await read({ kind: "world" });
    } else {
      const sheet = await read({ kind: "character-sheet", owner });
      if (sheet !== (participant.sheet ?? "")) participant.sheet = sheet;
      const text = await read({ kind: "character-journal", owner });
      if (text !== journal(item.memory)) {
        if (game.progress?.owner === owner) delete game.progress;
        item.memory = text ? [text] : [];
        // External Markdown is a whole-journal replacement. Old slot
        // addresses must not resolve to a different record after an edit.
        delete item.memoryNamespace;
        bindPrivateMemory(item);
        if (note && note.memories) {
          // The owner may also replace the summary. Its old journal index
          // cannot describe the replacement entry in either case.
          note.memories = 0;
          note.outdated = true;
        }
      }
    }
    if (participant.controller === "agent") {
      const text = await read(privateDocument(owner, gm));
      if (game.progress?.owner === owner && text !== (note?.text ?? "")) delete game.progress;
      if (note) {
        if (text !== note.text) note.outdated = false;
        note.text = text;
      }
      else if (text) game.continuity.push({ owner, text, exchanges: 0, memories: 0 });
    }
  }
  // A connected browser resuming from an old cursor also needs corrected
  // player records, even if no one takes another turn.
  if (needsNarrationId || updates(before, game.state).length) {
    return (await publish(store, game, { ...game, state: before }, { edits: [] })).record;
  }
  return game;
}

function editsFor(before: GameRecord | undefined, after: GameRecord) {
  const previous = before && documents(before);
  const edits: MarkdownEdit[] = [];
  for (const [key, { document, text }] of documents(after)) {
    const old = previous?.get(key)?.text ?? null;
    if (text !== old) edits.push({ document, before: old, after: text });
  }
  return edits;
}

export async function publish(
  store: Store, next: GameRecord, before?: GameRecord,
  { edits = editsFor(before, next), input }: { edits?: readonly MarkdownEdit[]; input?: PlayerInputDelivery } = {},
): Promise<{ record: GameRecord; events: PlayerUpdate[] }> {
  const events = updates(before?.state, next.state, input);
  const to = humanView(next.state).participant.id;
  const record = { ...next, cursor: (before?.cursor ?? 0) + events.length };
  const pending = next.state.pending;
  const prior = before?.state.pending ?? [];
  const result = await store.commit({
    key: crypto.randomUUID(), outcome: null, edits, deliveries: events.map((payload) => ({ to, payload })),
    enqueue: pending.filter(({ id }) => !prior.some((request) => request.id === id))
      .map(({ id }) => ({ id, payload: { kind: "request" } })),
    complete: prior.filter(({ id }) => !pending.some((request) => request.id === id)).map(({ id }) => id),
    // Interfaces with optional members are not structurally Json. Normalize
    // them once here, exactly as the private SQLite journal will encode them.
    checkpoint: JSON.parse(JSON.stringify(record)) as Json,
  });
  if (result.status !== "committed") throw new Error("Game records require owner reconciliation");
  return { record, events };
}
