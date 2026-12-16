import {
  diceResult, diceRollRecord, diceSpec, drawFace, sameDiceSpec,
  type DiceCall, type DiceRoll, type DiceRollRecord, type DurableDiceRoll,
} from "./dice";
import { memorySlot, readMemory, recallMemory, searchMemory, type MemoryMatch } from "./memory";
import { isReplayableRead, privateMemoryTools, tableTool, worldMemoryTools, type Participant, type ToolName } from "./protocol";
import {
  addParticipant, advanceScene, deliver, enqueueIntent, findParticipant, nextId, replyWake,
  type Check, type Delivery, type Request, type Roll, type TableState,
} from "./state";
import type { ResolvedSystem } from "./systems";
import { readWorld, searchWorld, updateWorld } from "./world";

export type DurableRoll = (requestId: string, checkId: string, produce: () => number[]) => Promise<number[]>;

export type ToolResult =
  | { ok: false; reason: string }
  | {
    ok: true;
    id?: string;
    text?: string;
    source?: string;
    memory?: readonly string[];
    matches?: readonly MemoryMatch[];
    nextOffset?: number;
    roster?: readonly Participant[];
    roll?: Roll;
    diceRoll?: DiceRoll;
  };

const gmTools: readonly ToolName[] = [
  "observe", "answer", "refuse", "adjudicate", "invite", "advance_scene", "handoff",
  ...worldMemoryTools, "write_world", "read_roster", "read_character", "change_character", "create_character",
  "system_reference", "roll_dice",
];
const characterTools: readonly ToolName[] = [...privateMemoryTools, "intent", "read_character", "system_reference"];
const narratorTools: readonly ToolName[] = ["ask_gm", "narrate"];
const clarificationTools: readonly ToolName[] = ["answer", "refuse"];

export function isClarification(state: TableState, request?: Request): boolean {
  return request?.intent.kind === "ask_gm"
    && findParticipant(state, request.from)?.participant.role === "narrator";
}

export function availableTools(actor: Participant, system: ResolvedSystem, clarification = false): readonly ToolName[] {
  if (actor.role === "gm" && clarification) return clarificationTools;
  if (actor.role === "gm") return system.checkDice.length ? [...gmTools, "offer_check", "roll_check"] : gmTools;
  if (actor.role === "character" && actor.controller === "agent") return characterTools;
  return actor.role === "narrator" ? narratorTools : [];
}

export function rejected(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

export class RoleDispatch {
  ended = false;
  yielded = false;
  private resolved = false;
  private offered = false;
  private refused = false;
  private fictionChanged = false;
  private readonly tools: ReadonlySet<ToolName>;

  constructor(
    private readonly state: TableState,
    private readonly actor: Participant,
    private readonly system: ResolvedSystem,
    private readonly random: () => number,
    private readonly recordRoll: (roll: Roll) => void,
    private readonly durableDiceRoll: DurableDiceRoll,
    private readonly request?: Request,
    private readonly durableRoll?: DurableRoll,
    private readonly narrationEnabled = false,
  ) {
    this.tools = new Set(availableTools(actor, system, isClarification(state, request)));
  }

  call(input: unknown, canRecordRoll: () => boolean, mode: "fresh" | "replay" = "fresh"): ToolResult | Promise<ToolResult> {
    if (this.ended) return rejected("Activation already ended");
    const parsed = tableTool.safeParse(input);
    if (!parsed.success) return rejected("Invalid Table tool call");
    const tool = parsed.data;
    if (mode === "replay" && !isReplayableRead(tool)) return rejected("Only read-only tools can be replayed");
    // Artwork is metadata on a provider GM batch, not an in-memory Table call.
    if (tool.name === "update_scene_art" || !this.tools.has(tool.name)) {
      return rejected("Tool is not available to this role");
    }

    switch (tool.name) {
      case "ask_gm": {
        if (!this.state.narration) return rejected("No committed scene to clarify");
        const id = nextId(this.state);
        // Schedule the consultation durably, but keep it out of the normal
        // exchange histories. The answer is needed only by this account.
        this.state.pending.push({ id, from: this.actor.id, intent: { kind: "ask_gm", text: tool.question } });
        this.ended = true;
        return { ok: true, id };
      }
      case "narrate":
        return this.narrate(tool.text);
      case "system_reference": {
        const reference = this.system.reference(this.actor.role, tool.id);
        return reference === null ? rejected("Reference is not available to this role") : { ok: true, text: reference };
      }
      case "remember": {
        findParticipant(this.state, this.actor.id)?.memory.push(tool.text);
        return { ok: true };
      }
      case "recall":
        return !tool.character || tool.character === this.actor.id
          ? recallMemory(findParticipant(this.state, this.actor.id)?.memory ?? [])
          : rejected("Cannot read another character's memory");
      case "search_memory":
      case "read_memory":
      case "update_memory": {
        const record = findParticipant(this.state, this.actor.id);
        if (!record) throw new Error("Missing private memory owner");
        if (tool.name === "search_memory") return searchMemory(record, tool.query);
        const slot = memorySlot(record, tool.id);
        const text = slot === undefined ? undefined : record.memory[slot];
        if (slot === undefined || text === undefined) return rejected("No such private memory");
        if (tool.name === "update_memory") {
          record.memory[slot] = tool.text;
          return { ok: true };
        }
        const result = readMemory(text, tool.offset);
        return result ?? rejected("Invalid private memory offset");
      }
      case "intent": {
        const result = tool.intent.kind === "wait" ? { ok: true } as const
          : enqueueIntent(this.state, this.actor.id, tool.intent);
        if (result.ok) this.ended = true;
        return result;
      }
      case "invite": {
        const participant = findParticipant(this.state, tool.character)?.participant;
        if (participant?.role !== "character" || participant.controller !== "agent") {
          return rejected("Only an agent character can be invited");
        }
        if (this.state.invitations.some(({ character }) => character === tool.character)
          || this.state.guest === tool.character) {
          return { ok: true };
        }
        this.state.invitations.push({ character: tool.character, sceneRevision: this.state.sceneRevision });
        return { ok: true };
      }
      case "handoff":
        this.yielded = true;
        this.state.handoff = true;
        return { ok: true };
      case "observe":
        if (!this.isCharacter(tool.to)) return rejected("Unknown observation recipient");
        if (!this.canChangeFiction()) return rejected("This exchange cannot deliver consequences");
        this.fictionChanged = true;
        return { ok: true, id: this.observe(tool.to, tool.text, this.request?.id) };
      case "answer":
        if (!this.isCurrent(tool.request)) return rejected("No such current request");
        return this.reply("answer", tool.text);
      case "refuse":
        return this.refuse(tool.request, tool.reason, canRecordRoll);
      case "adjudicate": {
        if (!this.isCurrent(tool.request)) return rejected("No such current request");
        if (!this.canChangeFiction()) return rejected("Cannot adjudicate this request");
        const observations = tool.observations ?? [];
        const worldChanged = tool.world !== undefined && tool.world !== this.state.world;
        if (!worldChanged && !observations.length) return rejected("Adjudication needs an outcome");
        if (observations.some(({ to }) => !this.isCharacter(to))) return rejected("Unknown observation recipient");
        if (tool.world !== undefined) this.state.world = tool.world;
        for (const { to, text } of observations) this.observe(to, text, tool.request);
        this.fictionChanged = true;
        this.resolved = true;
        return { ok: true };
      }
      case "advance_scene":
        if (!this.canChangeFiction()) return rejected("This exchange cannot advance the scene");
        advanceScene(this.state);
        this.fictionChanged = true;
        return { ok: true };
      case "search_world":
        return searchWorld(this.state, tool.query, tool.offset);
      case "read_world":
        return readWorld(this.state, tool.id, tool.offset) ?? rejected("Invalid world record or offset");
      case "update_world": {
        const id = updateWorld(this.state.worldMemory, tool.text, tool.id);
        return id ? { ok: true, id } : rejected("No such editable world note");
      }
      case "write_world":
        if (!this.canChangeFiction()) return rejected("This exchange cannot update the world");
        if (this.state.world !== tool.text) this.fictionChanged = true;
        this.state.world = tool.text;
        return { ok: true };
      case "read_roster":
        return { ok: true, roster: this.state.participants.map(({ participant }) => structuredClone(participant)) };
      case "read_character": {
        const id = tool.character ?? this.actor.id;
        if (this.actor.role !== "gm" && id !== this.actor.id) return rejected("Cannot read another character's sheet");
        const participant = findParticipant(this.state, id)?.participant;
        return participant?.role === "character" ? { ok: true, text: participant.sheet ?? "" }
          : rejected("Unknown character");
      }
      case "create_character":
        if (!this.canChangeFiction()) return rejected("This exchange cannot create a character");
        if (findParticipant(this.state, tool.id)) return rejected("Participant ID is already in use");
        addParticipant(this.state, {
          id: tool.id, name: tool.label, role: "character", controller: "agent", sheet: tool.sheet,
        });
        this.fictionChanged = true;
        return { ok: true, id: tool.id };
      case "change_character": {
        if (!this.canChangeFiction()) return rejected("This exchange cannot update a character");
        const participant = findParticipant(this.state, tool.character)?.participant;
        if (participant?.role !== "character") return rejected("Unknown character");
        participant.sheet = tool.sheet;
        deliver(this.state, { kind: "character_change", to: participant.id, text: tool.text, request: this.request?.id });
        this.fictionChanged = true;
        if (this.request?.intent.kind === "request_character_change" && this.request.from === participant.id) {
          this.resolved = true;
        }
        return { ok: true };
      }
      case "offer_check":
        return this.offerCheck(tool.request, tool.difficulty, tool.stakes);
      case "roll_check":
        return this.rollCheck(tool.id, canRecordRoll);
      case "roll_dice":
        return this.rollDice(tool, canRecordRoll);
    }
  }

  finish(): string | undefined {
    const intent = this.request?.intent;
    if (this.actor.role === "narrator" && !this.ended) return "The Narrator did not submit an account or a question";
    if (!this.resolved) {
      if (intent?.kind === "ask_gm") return "The GM did not answer the pending question";
      if (intent?.kind === "request_character_change") return "The GM did not resolve the pending character change";
      if (intent?.kind === "perform_action" && !this.fictionChanged) return "The GM did not resolve the pending action";
      if (intent?.kind === "check_response") {
        if (intent.choice === "negotiate") return "The GM did not resolve the proposed stakes";
        if (intent.choice === "accept" && !this.fictionChanged) return "The GM did not resolve the accepted check";
      }
    }
  }

  deliverTurnFeedback(): string | undefined {
    const request = this.request;
    if (!request) return;
    const sender = findParticipant(this.state, request.from);
    if (sender?.participant.controller !== "human") return;
    // Every delivery made during this activation is tagged with its request ID.
    if (sender.inbox.at(-1)?.request === request.id
      || this.state.narration?.observations.some(({ to, request: id }) => to === request.from && id === request.id)) return;

    const { intent } = request;
    let text: string;
    if (intent.kind === "say") {
      text = "You can't yet tell how your words were received.";
    } else if (intent.kind === "perform_action" || (intent.kind === "check_response" && intent.choice === "accept")) {
      text = "You can't yet tell what came of your attempt.";
    } else if (intent.kind === "wait") {
      text = "As you wait, you can't tell what, if anything, has changed.";
    } else if (intent.kind === "check_response" && intent.choice === "decline") {
      text = "You leave the outcome untested.";
    } else {
      return;
    }
    // Publish this directly. Only the GM's observations need a Narrator pass.
    return deliver(this.state, { kind: "observation", to: request.from, request: request.id, text }).id;
  }

  private observe(to: string, text: string, request?: string): string {
    const observation: Omit<Delivery, "id"> = { kind: "observation", to, text, request };
    if (!this.narrationEnabled || findParticipant(this.state, to)?.participant.controller !== "human") {
      return deliver(this.state, observation).id;
    }
    const id = nextId(this.state);
    const narration = this.state.narration ??= { id: crypto.randomUUID(), observations: [], clarifications: [] };
    narration.observations.push({ ...observation, id });
    return id;
  }

  private narrate(text: string): ToolResult {
    const first = this.state.narration?.observations[0];
    const narrator = findParticipant(this.state, this.actor.id);
    if (!first || !narrator) return rejected("No committed scene to narrate");
    // The GM's exchange history includes the human inbox. Give both roles
    // exactly the published account, without adding the source to any inbox.
    const delivery = deliver(this.state, { kind: "observation", to: first.to, request: first.request, text });
    narrator.memory.push(delivery.text);
    delete this.state.narration;
    this.ended = true;
    return { ok: true, id: delivery.id };
  }

  private isCharacter(id: string): boolean {
    return findParticipant(this.state, id)?.participant.role === "character";
  }

  private isCurrent(id: string): boolean {
    return this.request?.id === id && !this.resolved;
  }

  private check(): Check | undefined {
    const intent = this.request?.intent;
    return intent?.kind === "check_response" ? this.state.checks.find((check) => check.id === intent.id) : undefined;
  }

  private canChangeFiction(): boolean {
    return !this.refused && !this.offered && this.request?.intent.kind !== "ask_gm"
      && (this.request?.intent.kind !== "check_response" || this.check()?.status === "rolled");
  }

  private async refuse(requestId: string, reason: string, canRecordRoll: () => boolean): Promise<ToolResult> {
    if (!this.isCurrent(requestId)) return rejected("No such current request");
    const check = this.check();
    if (this.fictionChanged || check?.status === "rolled") {
      return rejected("Cannot refuse after recording consequences or rolling");
    }
    if (check?.status === "accepted" && this.durableRoll) {
      // A restored checkpoint can lag the operation journal. A miss must not draw or save dice.
      const missingReceipt = new Error("No durable receipt for this check");
      const absent = Symbol("absent roll receipt");
      let values: number[] | typeof absent;
      try {
        values = await this.durableRoll(requestId, check.id, () => { throw missingReceipt; });
      } catch (error) {
        if (error !== missingReceipt) throw error;
        values = absent;
      }
      if (!canRecordRoll()) return rejected("Roll activation ended");
      if (values !== absent) {
        this.applyRoll(check, values);
        return rejected("Cannot refuse after recording consequences or rolling");
      }
    }
    this.refused = true;
    return this.reply("refusal", reason);
  }

  private reply(kind: "answer" | "refusal", text: string): ToolResult {
    const request = this.request;
    if (!request) return rejected("No current request");
    if (request.intent.kind === "ask_gm" && isClarification(this.state, request)) {
      if (!this.state.narration) return rejected("No committed scene to clarify");
      this.state.narration.clarifications.push({ question: request.intent.text, kind, text });
      this.resolved = true;
      return { ok: true };
    }
    const check = this.check();
    if (check && check.status !== "rolled") {
      if (kind !== "refusal" && check.status !== "declined") {
        return rejected("Resolve the pending check before answering");
      }
      check.status = "declined";
    }
    this.resolved = true;
    const delivery = deliver(this.state, { kind, to: request.from, text, request: request.id });
    if (kind === "answer" || request.intent.kind === "ask_gm") replyWake(this.state, delivery);
    return { ok: true, id: delivery.id };
  }

  private offerCheck(requestId: string, difficulty: number, stakes: string): ToolResult {
    const request = this.request;
    if (!request || !this.isCurrent(requestId)) return rejected("No such current request");
    if (this.fictionChanged) return rejected("A check must be offered before recording consequences");
    const previous = this.check();
    if (request.intent.kind !== "perform_action" && previous?.status !== "negotiating") {
      return rejected("Checks require an action or stakes negotiation");
    }
    if (previous) previous.status = "superseded";
    const id = nextId(this.state);
    this.state.checks.push({
      id, request: requestId, originalRequest: previous?.originalRequest ?? requestId,
      character: request.from, sceneRevision: this.state.sceneRevision,
      stakes, difficulty, status: "offered", ...(previous ? { replaces: previous.id } : {}),
    });
    replyWake(this.state, deliver(this.state, {
      kind: "check_offer", to: request.from, text: stakes, check: id, request: requestId,
    }));
    this.offered = true;
    this.resolved = true;
    return { ok: true, id };
  }

  private async rollCheck(id: string, canRecordRoll: () => boolean): Promise<ToolResult> {
    const check = this.check();
    const request = this.request;
    if (!request || check?.id !== id || (check.status !== "accepted" && check.status !== "rolled")) {
      return rejected("Only the current, accepted check can roll");
    }
    let roll = this.state.rolls.find((receipt) => receipt.check === id);
    if (!roll) {
      const dice = this.system.checkDice;
      let produced: number[] | undefined;
      const produce = () => {
        if (!canRecordRoll()) throw new Error("Roll activation ended");
        produced ??= dice.map(({ sides }) => drawFace(this.random, sides));
        return [...produced];
      };
      const values = this.durableRoll ? await this.durableRoll(request.id, id, produce) : produce();
      if (!canRecordRoll()) return rejected("Roll activation ended");
      roll = this.applyRoll(check, values);
    }
    check.status = "rolled";
    return { ok: true, roll: structuredClone(roll) };
  }

  private async rollDice(call: DiceCall, canRecordRoll: () => boolean): Promise<ToolResult> {
    if (!this.request) return rejected("Dice rolls require a current request");
    const { id } = call;
    const groups = diceSpec(call);
    let produced: DiceRollRecord | undefined;
    const saved = diceRollRecord.parse(await this.durableDiceRoll(this.request.id, id, () => {
      if (!canRecordRoll()) throw new Error("Roll activation ended");
      produced ??= {
        id, groups, faces: groups.map(({ count, sides }) => Array.from({ length: count }, () => drawFace(this.random, sides))),
      };
      return structuredClone(produced);
    }));
    if (!canRecordRoll()) return rejected("Roll activation ended");
    if (saved.id !== id) throw new Error("Incorrect durable dice roll ID");
    if (!sameDiceSpec(saved.groups, groups)) return rejected("Dice roll ID already used for another specification");
    return { ok: true, diceRoll: diceResult(saved) };
  }

  private applyRoll(check: Check, values: number[]): Roll {
    const dice = this.system.checkDice;
    if (!Array.isArray(values) || values.length !== dice.length) throw new Error("Invalid roll receipt length");
    const roll = {
      check: check.id,
      dice: dice.map(({ label, sides }, index) => {
        const value = values[index];
        if (value === undefined || !Number.isInteger(value) || value < 1 || value > sides) {
          throw new Error("Invalid die value in roll receipt");
        }
        return { label, value };
      }),
    };
    this.recordRoll(roll);
    this.state.rolls.push(roll);
    check.status = "rolled";
    return roll;
  }
}
