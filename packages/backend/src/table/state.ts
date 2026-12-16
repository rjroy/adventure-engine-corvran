import type { DiceRollRecord } from "./dice";
import type { CharacterIntent, HumanIntent, Participant } from "./protocol";
import type { Resolution } from "./resolution";

export interface Request {
  id: string;
  from: string;
  intent: CharacterIntent;
}

export interface Check {
  id: string;
  request: string;
  originalRequest: string;
  character: string;
  sceneRevision: number;
  difficulty: number;
  stakes: string;
  status: "offered" | "negotiating" | "superseded" | "declined" | "accepted" | "rolled" | "stale";
  replaces?: string;
}

export interface Roll {
  check: string;
  dice: { label: string; value: number }[];
}

export interface Delivery {
  id: string;
  to: string;
  kind: "observation" | "answer" | "refusal" | "check_offer" | "character_change";
  text: string;
  request?: string;
  check?: string;
}

export interface Narration {
  /** Older checkpoints have this assigned when reopened. */
  id?: string;
  observations: Delivery[];
  clarifications: { question: string; kind: "answer" | "refusal"; text: string }[];
}

export type Receipt =
  | { ok: true; id?: string; memory?: readonly string[] }
  | { ok: false; reason: string };

export interface ParticipantRecord {
  participant: Participant;
  inbox: Delivery[];
  read: number;
  memory: string[];
  /** Identifies this owner's journal, not its contents. */
  memoryNamespace?: string;
}

export interface TableState {
  version: 1;
  system: { id: string; version: number };
  participants: ParticipantRecord[];
  world: string;
  /** Private GM notes, separate from the current world description. */
  worldMemory: { namespace: string; notes: string[] };
  sceneRevision: number;
  nextId: number;
  pending: Request[];
  requests: Request[];
  invitations: { character: string; sceneRevision: number }[];
  wakes: { character: string; delivery: string }[];
  narration?: Narration;
  guest: string | null;
  handoff: boolean;
  floor: "human" | "table" | "paused";
  pausedFrom: "human" | "table" | null;
  pauseReason?: string;
  budget: { activations: number; calls: number; tokens: number; elapsedMs: number };
  /** Game scheduler metadata, absent in older saves and never projected to clients. */
  playerTurn?: { requestId?: string; inboxStart: number; feedbackId?: string; resolution?: Resolution };
  receipts: { key: string; intent: HumanIntent; receipt: Extract<Receipt, { ok: true }> }[];
  checks: Check[];
  rolls: Roll[];
  /** In-memory runtime only. The daemon stores auxiliary rolls in its operation journal. */
  pendingDiceRolls?: { requestId: string; roll: DiceRollRecord }[];
}

export const emptyBudget = () => ({ activations: 0, calls: 0, tokens: 0, elapsedMs: 0 });

export function skippableNarrationId(state: TableState): string | undefined {
  if (state.floor === "paused" && state.pausedFrom === "table" && state.narration?.observations.length) {
    return state.narration.id;
  }
}

export function addParticipant(state: TableState, participant: Participant): void {
  const record: ParticipantRecord = { participant, inbox: [], read: 0, memory: [] };
  bindPrivateMemory(record);
  state.participants.push(record);
}

export function bindPrivateMemory(record: ParticipantRecord): void {
  if (record.participant.role === "character" && record.participant.controller === "agent") {
    record.memoryNamespace ??= crypto.randomUUID();
  }
}

export function findParticipant(state: TableState, id: string): ParticipantRecord | undefined {
  return state.participants.find((record) => record.participant.id === id);
}

export const nextId = (state: TableState) => String(state.nextId++);

export function deliver(state: TableState, delivery: Omit<Delivery, "id">): Delivery {
  const recipient = findParticipant(state, delivery.to);
  if (!recipient) throw new Error("Unknown delivery recipient");
  const addressed = { ...delivery, id: nextId(state) };
  recipient.inbox.push(addressed);
  return addressed;
}

export function replyWake(state: TableState, delivery: Delivery): void {
  const recipient = findParticipant(state, delivery.to)?.participant;
  if (recipient?.role === "character" && recipient.controller === "agent") {
    state.wakes.push({ character: recipient.id, delivery: delivery.id });
  }
}

export function enqueueIntent(state: TableState, actor: string, intent: CharacterIntent): Receipt {
  // A spoken address is attempted delivery, not a roster lookup. Only the GM resolves who hears it.
  if (intent.kind === "check_response") {
    const check = state.checks.find((entry) => entry.id === intent.id && entry.character === actor);
    if (check?.status !== "offered" || check.sceneRevision !== state.sceneRevision) {
      return { ok: false, reason: "No current check offer for this character" };
    }
    check.status = intent.choice === "accept" ? "accepted" : intent.choice === "decline" ? "declined" : "negotiating";
  }
  const id = nextId(state);
  // Human command provenance belongs to the receipt, not the simulated request.
  const request: Request = {
    id, from: actor, intent: intent.kind === "ask_gm" ? { kind: intent.kind, text: intent.text } : intent,
  };
  state.pending.push(request);
  state.requests.push(request);
  return { ok: true, id };
}

export function advanceScene(state: TableState): void {
  state.sceneRevision++;
  state.invitations = [];
  for (const check of state.checks) {
    if (check.status === "offered") check.status = "stale";
  }
  state.wakes = state.wakes.filter((wake) => {
    const delivery = findParticipant(state, wake.character)?.inbox.find(({ id }) => id === wake.delivery);
    return delivery?.kind !== "check_offer";
  });
}

export function settleFloor(state: TableState): void {
  if (state.pending.length || state.wakes.length || state.narration) {
    state.floor = "table";
    return;
  }
  if (state.guest || state.handoff || !state.invitations.length) {
    state.guest = null;
    state.handoff = false;
    state.floor = "human";
  } else {
    state.floor = "table";
  }
}
