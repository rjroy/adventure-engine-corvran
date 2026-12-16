import {
  PlayerDeliverySchema, PlayerEventSchema, PlayerStateSchema,
  type PlayerCommand, type PlayerSnapshot,
} from "@corvran/shared";
import { temporaryProviderPause } from "../activation-pause";
import type { PlayerGame } from "../player-api";
import type { Delivery, Store } from "../storage";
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

/** Persist the same allowlisted view that a snapshot would return, with no
 * events (or cursor increments) for purely private activity. */
export function updates(before: TableState | undefined, after: TableState): Delivery[] {
  const { participant, inbox } = humanView(after);
  const to = participant.id;
  const deliveries: Delivery[] = inbox.slice(before ? humanView(before).inbox.length : 0).map((delivery) => ({
    to, payload: { kind: "delivery", delivery: PlayerDeliverySchema.parse(delivery) },
  }));
  const state = projection(after);
  if (!before || JSON.stringify(projection(before)) !== JSON.stringify(state)) {
    deliveries.push({ to, payload: { kind: "state", state } });
  }
  return deliveries;
}

export function playerFeed(
  store: Store, current: () => { state: TableState; cursor: number },
  rules: NonNullable<PlayerSnapshot["rules"]>,
  command: (input: PlayerCommand) => Promise<Receipt>, shutdown: AbortSignal,
) {
  const human = humanView(current().state).participant.id;
  const waiters = new Set<() => void>();
  function notify() {
    for (const wake of waiters) wake();
  }
  const player: PlayerGame = {
    snapshot() {
      const { state, cursor } = current();
      const snapshot: PlayerSnapshot = {
        version: 1, cursor, ...projection(state),
        rules: structuredClone(rules),
        transcript: humanView(state).inbox.map((item) => PlayerDeliverySchema.parse(item)),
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
        if (after >= current().cursor) {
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
        for (const { cursor, payload } of items) {
          if (stop.aborted) return;
          if (!payload || typeof payload !== "object" || cursor !== after + 1) throw new Error("Invalid player event");
          const event = PlayerEventSchema.parse({ ...payload, version: 1, cursor });
          if (event.kind === "state") {
            if (event.state.pauseReason) event.state.pauseReason = publicPause(event.state.pauseReason);
            // Older replay events did not identify the account to skip.
            if (!event.state.narrationId) delete event.state.canSkipNarration;
          }
          yield event;
          after = cursor;
        }
      }
    },
  };
  return { player, notify };
}
