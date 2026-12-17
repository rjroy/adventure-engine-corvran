import {
  PlayerEventSchema, PlayerOutcomeDeliverySchema, PlayerStateSchema,
  type PlayerCommand, type PlayerDelivery, type PlayerInputDelivery, type PlayerIntent, type PlayerSnapshot, type PlayerState,
} from "@corvran/shared";
import { temporaryProviderPause } from "../activation-pause";
import type { PlayerGame } from "../player-api";
import type { OutboxItem, Store } from "../storage";
import type { Receipt, TableState } from "../table";
import { resolutionPause } from "../table/resolution";
import { skippableNarrationId } from "../table/state";

// The scheduler can describe an unresolved *private* request. Only expose
// operational reasons to the player, including when replaying older events.
function publicPause(reason: string | undefined) {
  if (!reason || reason === "Paused by the human" || reason === temporaryProviderPause || reason === resolutionPause
    || /^Exchange (activation|tool call|token|time) budget reached$/.test(reason)) {
    return reason;
  }
  return "The Table could not finish the turn. Resume to retry.";
}

export function humanView(state: TableState) {
  const human = state.participants.find(({ participant }) => participant.controller === "human");
  if (!human || human.participant.role !== "character") throw new Error("Missing human character");
  return {
    participant: human.participant, inbox: human.inbox, memory: human.memory,
    checks: state.checks.filter((check) => check.character === human.participant.id),
    sceneRevision: state.sceneRevision, floor: state.floor, pauseReason: publicPause(state.pauseReason),
  };
}

function projection(state: TableState) {
  const view = humanView(state);
  const offer = view.checks.findLast((check) =>
    check.status === "offered" && check.sceneRevision === view.sceneRevision);
  const narrationId = skippableNarrationId(state);
  return PlayerStateSchema.parse({
    character: view.participant,
    floor: view.floor,
    sceneRevision: view.sceneRevision,
    pending: (state.pausedFrom ?? state.floor) === "table",
    pauseReason: view.pauseReason,
    ...(narrationId ? { canSkipNarration: true, narrationId } : {}),
    memory: view.memory,
    activeCheck: offer && { id: offer.id, difficulty: offer.difficulty },
  });
}

export function acceptedInput(intent: PlayerIntent, request: string | undefined, speaker: string): PlayerInputDelivery | undefined {
  if (intent.kind !== "say" && intent.kind !== "perform_action" && intent.kind !== "ask_gm") return;
  if (intent.kind === "ask_gm" && intent.source === "redraw") return;
  if (!request) throw new Error("Accepted player input is missing its request ID");

  // Table-generated request and outcome IDs are decimal strings. This ID
  // stays distinct from both without advancing the simulation's ID counter.
  const base = { id: `input:${request}`, request, text: intent.text };
  switch (intent.kind) {
    case "say": return { ...base, kind: intent.kind, speaker };
    case "perform_action": return { ...base, kind: intent.kind };
    case "ask_gm": return { ...base, kind: intent.kind, private: true };
  }
}

export type PlayerUpdate = { kind: "delivery"; delivery: PlayerDelivery } | { kind: "state"; state: PlayerState };

/** Persist the same allowlisted view that a snapshot would return, with no
 * events (or cursor increments) for purely private activity. */
export function updates(before: TableState | undefined, after: TableState, input?: PlayerInputDelivery): PlayerUpdate[] {
  const { inbox } = humanView(after);
  const events: PlayerUpdate[] = [];
  if (input) events.push({ kind: "delivery", delivery: input });
  for (const delivery of inbox.slice(before ? humanView(before).inbox.length : 0)) {
    events.push({ kind: "delivery", delivery: PlayerOutcomeDeliverySchema.parse(delivery) });
  }
  const state = projection(after);
  if (!before || JSON.stringify(projection(before)) !== JSON.stringify(state)) {
    events.push({ kind: "state", state });
  }
  return events;
}

function playerEvent({ cursor, payload }: OutboxItem, after: number) {
  if (!payload || typeof payload !== "object" || cursor !== after + 1) throw new Error("Invalid player event");
  return PlayerEventSchema.parse({ ...payload, version: 1, cursor });
}

export async function playerFeed(
  store: Store, current: () => { state: TableState; cursor: number },
  rules: NonNullable<PlayerSnapshot["rules"]>,
  command: (input: PlayerCommand) => Promise<Receipt>, shutdown: AbortSignal,
) {
  const initial = current();
  const human = humanView(initial.state).participant.id;
  const transcript: PlayerDelivery[] = [];
  let restoredCursor = 0;
  // The outbox is the ordered transcript, including older outcome events.
  // Rebuild once, never infer inputs from old Table requests or receipts.
  for (const item of await store.replay(human, 0)) {
    const event = playerEvent(item, restoredCursor);
    restoredCursor = event.cursor;
    if (event.kind === "delivery") transcript.push(event.delivery);
  }
  if (restoredCursor !== initial.cursor) throw new Error("Player feed does not match the committed cursor");

  const waiters = new Set<() => void>();
  function published(events: readonly PlayerUpdate[]) {
    if (!events.length) return;
    for (const event of events) {
      if (event.kind === "delivery") transcript.push(event.delivery);
    }
    for (const wake of waiters) wake();
  }
  const player: PlayerGame = {
    snapshot() {
      const { state, cursor } = current();
      const snapshot: PlayerSnapshot = {
        version: 1, cursor, ...projection(state),
        rules: structuredClone(rules),
        transcript: structuredClone(transcript),
      };
      return Promise.resolve(snapshot);
    },
    async submit(input) {
      const result = await command(input);
      if (!result.ok) return { status: "conflict" };
      return { version: 1, key: input.key, status: "accepted", requestId: result.id };
    },
    async *events(after, signal) {
      const stop = AbortSignal.any([signal, shutdown]);
      while (!stop.aborted) {
        // Check the committed cursor before sleeping, not after reading the
        // outbox: a publication during replay must not strand the viewer.
        const committedCursor = current().cursor;
        if (after >= committedCursor) {
          await new Promise<void>((resolve) => {
            const wake = () => {
              waiters.delete(wake);
              stop.removeEventListener("abort", wake);
              resolve();
            };
            waiters.add(wake);
            stop.addEventListener("abort", wake, { once: true });
          });
          continue;
        }
        const items = await store.replay(human, after);
        if (!items.length) throw new Error("Player feed is missing committed events");
        for (const item of items) {
          if (stop.aborted) return;
          if (item.cursor > committedCursor) break;
          const event = playerEvent(item, after);
          if (event.kind === "state") {
            if (event.state.pauseReason) event.state.pauseReason = publicPause(event.state.pauseReason);
            // Older replay events did not identify the account to skip.
            if (!event.state.narrationId) delete event.state.canSkipNarration;
          }
          yield event;
          after = event.cursor;
        }
      }
    },
  };
  return { player, published };
}
