import { isClarification } from "./dispatch";
import { findParticipant, type Request, type TableState } from "./state";

export const resolutionAttemptLimit = 3;
export const resolutionPause = "The Table could not finish the turn after three attempts. Resume to retry.";

export type BudgetLimit = "activations" | "time";

export interface Resolution {
  trigger: BudgetLimit;
  attempts: number;
}

function human(state: TableState) {
  const record = state.participants.find(({ participant }) => participant.controller === "human");
  if (!record) throw new Error("Table has no bound human");
  return record;
}

export function trackPlayerTurn(state: TableState, requestId: string | undefined) {
  state.playerTurn = { requestId, inboxStart: human(state).inbox.length };
}

export function restorePlayerTurn(state: TableState) {
  if (state.playerTurn || (state.pausedFrom ?? state.floor) !== "table") return;
  const receipt = state.receipts.findLast(({ intent }) =>
    intent.kind !== "remember" && intent.kind !== "recall");
  const requestId = receipt?.receipt.id;
  const inbox = human(state).inbox;
  // Version 1 saves without the marker still have monotonic request/delivery
  // IDs. Continue has no request ID, so only new deliveries can count for it.
  const first = requestId === undefined ? -1 : inbox.findIndex(({ id }) => Number(id) > Number(requestId));
  state.playerTurn = { requestId, inboxStart: first === -1 ? inbox.length : first };
}

export function playerSawOutcome(state: TableState): boolean {
  const turn = state.playerTurn;
  return !!turn && human(state).inbox.slice(turn.inboxStart).some(({ id }) => id !== turn.feedbackId);
}

export function finishResolution(state: TableState, before: TableState, yielded: boolean): boolean {
  if (resolutionRequest(state)) return false;
  // An explicit GM handoff may publish a sufficient buffered account without
  // requiring the GM to repeat it. A silent batch alone does not release it.
  if (!playerSawOutcome(state) && !(yielded && state.narration?.observations.length)) return false;
  publishBufferedNarration(state, human(before).inbox.length);
  handBack(state);
  return true;
}

export function resolutionRequest(state: TableState): Request | undefined {
  return state.pending.find((request) => !isClarification(state, request));
}

/** Publish only observations already addressed to the human. A Narrator's
 * private consultation is not a delivery and is unnecessary once it is bypassed. */
export function publishBufferedNarration(state: TableState, beforeNewDeliveries = human(state).inbox.length) {
  if (!state.narration) return;
  for (const delivery of state.narration.observations) {
    const recipient = findParticipant(state, delivery.to);
    if (recipient?.participant.controller !== "human") throw new Error("Invalid narration recipient");
    recipient.inbox.splice(beforeNewDeliveries++, 0, delivery);
  }
  state.pending = state.pending.filter((request) => !isClarification(state, request));
  delete state.narration;
}

/** Stop at a player boundary without consuming a wake or invitation. */
export function handBack(state: TableState) {
  state.floor = "human";
  state.guest = null;
  state.handoff = false;
  delete state.playerTurn;
}
