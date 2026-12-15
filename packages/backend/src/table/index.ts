import { ExchangeTokenBudgetExhausted, temporaryProviderPause, TemporaryProviderUnavailable } from "../activation-pause";
import type { DurableDiceRoll } from "./dice";
import { availableTools, isClarification, rejected, RoleDispatch, type DurableRoll, type ToolResult } from "./dispatch";
import { checkpointReadLimit, humanCommand, participantInput, type Participant, type ReplayableRead, type ToolName } from "./protocol";
import {
  addParticipant, bindPrivateMemory, emptyBudget, enqueueIntent, findParticipant, settleFloor, skippableNarrationId,
  type Check, type Delivery, type Narration, type Receipt, type Request, type TableState,
} from "./state";
import { resolveSystem, type ResolvedSystem } from "./systems";

export type { CharacterIntent, HumanCommand, HumanIntent, Participant, Role, Tool, ToolName } from "./protocol";
export { characterIntent, humanCommand, tableTool } from "./protocol";
export type { Check, Delivery, Receipt, Request, Roll, TableState } from "./state";
export type { DurableRoll, ToolResult } from "./dispatch";
export type { DiceRoll, DiceRollRecord, DurableDiceRoll } from "./dice";
export { resolveSystem, SYSTEM_MANIFEST } from "./systems";

export interface Activation {
  readonly actor: Readonly<Participant>;
  readonly sceneRevision: number;
  readonly request?: Readonly<Request>;
  readonly narration?: Readonly<Narration>;
  readonly clarifying?: boolean;
  readonly resumedBy?: Readonly<Delivery>;
  readonly resumedRequest?: Readonly<Request>;
  readonly relatedCheck?: Readonly<Check>;
  readonly checkAttempt?: Readonly<Request>;
  readonly inbox: readonly Readonly<Delivery>[];
  readonly recent: readonly Readonly<Delivery>[];
  readonly memory: readonly string[];
  readonly checks: readonly Readonly<Check>[];
  readonly introduction: string;
  readonly tools: readonly ToolName[];
  readonly signal: AbortSignal;
  call(tool: unknown): Promise<ToolResult>;
  /** Restore a validated daemon checkpoint read before issuing any fresh calls. */
  replayRead(tool: ReplayableRead): Promise<ToolResult>;
  readonly remainingTokens: number;
  /** Pause if a generation cannot fit. Only reportTokens charges usage. */
  preflightTokens(estimate: number): boolean;
  /** Report newly used tokens, not a cumulative count. False means stop. */
  reportTokens(tokens: number): boolean;
}

export type Agent = (activation: Activation) => void | Promise<void>;

const budgetPauseReasons = {
  calls: "Exchange tool call budget reached",
  tokens: "Exchange token budget reached",
  time: "Exchange time budget reached",
} as const;
type BudgetPause = keyof typeof budgetPauseReasons;

export interface RuntimeOptions {
  agents?: Readonly<Partial<Record<string, Agent>>>;
  runAgent?: Agent;
  random?: () => number;
  /** Load or persist ordered die values for this adventure before returning them. */
  durableRoll?: DurableRoll;
  /** Load or persist a request-scoped auxiliary roll before returning it. */
  durableDiceRoll?: DurableDiceRoll;
  activationBudget?: number;
  toolCallBudget?: number;
  tokenBudget?: number;
  elapsedBudgetMs?: number;
  onActivation?: (event: Readonly<{
    actor: string; trigger: "request" | "invitation" | "reply" | "narration";
    requestId?: string;
    budgetPause?: BudgetPause;
    outcome: "committed" | "paused"; elapsedMs: number; calls: number; tokens: number;
  }>) => void;
}

export interface OpenTableOptions extends RuntimeOptions {
  system: string;
  participants: readonly Participant[];
  world?: string;
  packageDirectories?: readonly string[];
}

function positiveLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("Table budgets must be positive integers");
  return value;
}

export class Table {
  private busy = false;
  private readonly limits: TableState["budget"];

  constructor(
    private state: TableState,
    private readonly system: ResolvedSystem,
    private readonly runtime: RuntimeOptions = {},
  ) {
    this.limits = {
      activations: positiveLimit(runtime.activationBudget ?? 12),
      calls: positiveLimit(runtime.toolCallBudget ?? 64),
      tokens: positiveLimit(runtime.tokenBudget ?? 65_536),
      elapsedMs: positiveLimit(runtime.elapsedBudgetMs ?? 5 * 60_000),
    };
  }

  /** Private daemon state for inspection and future storage, never a player view. */
  inspect(): TableState {
    return structuredClone(this.state);
  }

  get tokenBudget() {
    return this.limits.tokens;
  }

  humanView() {
    const human = this.state.participants.find(({ participant }) => participant.controller === "human");
    if (!human) throw new Error("Table has no bound human");
    return structuredClone({
      participant: human.participant,
      sceneRevision: this.state.sceneRevision,
      floor: this.state.floor,
      pauseReason: this.state.pauseReason,
      inbox: human.inbox,
      memory: human.memory,
      checks: this.state.checks.filter((check) => check.character === human.participant.id),
    });
  }

  /** Server-side role lookup. Public human access must bind the human first. */
  systemView(participantId: string) {
    const participant = findParticipant(this.state, participantId)?.participant;
    if (!participant) throw new Error("Unknown Table participant");
    const checkDice: readonly { label: string; sides: number }[] = participant.role === "gm"
      ? this.system.checkDice.map(({ label, sides }) => ({ label, sides }))
      : [];
    return {
      introduction: this.system.introduction(participant.role),
      references: this.system.references(participant.role),
      checkDice,
      tools: [...availableTools(participant, this.system)],
      reference: (id: string) => this.system.reference(participant.role, id),
    };
  }

  submit(input: unknown): Receipt {
    const parsed = humanCommand.safeParse(input);
    if (!parsed.success) return rejected("Invalid human command");
    const { intent, key, expectedRevision } = parsed.data;
    const state = this.state;
    const previous = state.receipts.find((record) => record.key === key);
    if (previous) {
      return JSON.stringify(intent) === JSON.stringify(previous.intent) ? structuredClone(previous.receipt)
        : rejected("Idempotency key already used for another intent");
    }
    if (expectedRevision !== state.sceneRevision) return rejected("Scene revision has changed");
    if (this.busy) return rejected("An activation is running");
    const human = state.participants.find(({ participant }) => participant.controller === "human");
    if (!human) throw new Error("Table has no bound human");

    let receipt: Receipt;
    if (intent.kind === "recall") {
      receipt = { ok: true, memory: [...human.memory] };
    } else if (intent.kind === "remember") {
      human.memory.push(intent.text);
      receipt = { ok: true };
    } else if (intent.kind === "skip_narration") {
      const narration = state.narration;
      if (!narration || skippableNarrationId(state) !== intent.narrationId) return rejected("No matching paused narration");
      // These observations already have committed delivery IDs. Publish them
      // unchanged and remove the consultation without running another turn.
      for (const observation of narration.observations) human.inbox.push(observation);
      state.pending = state.pending.filter((request) => !isClarification(state, request));
      delete state.narration;
      state.pausedFrom = null;
      delete state.pauseReason;
      state.budget = emptyBudget();
      settleFloor(state);
      receipt = { ok: true };
    } else {
      if (state.floor !== "human") return rejected("The human does not have the floor");
      if (intent.kind === "continue") {
        receipt = { ok: true };
      } else {
        receipt = enqueueIntent(state, human.participant.id, intent);
        if (!receipt.ok) return receipt;
        if (intent.kind === "say" || intent.kind === "perform_action") state.invitations = [];
        if (intent.kind === "ask_gm") state.handoff = true;
      }
      state.budget = emptyBudget();
      settleFloor(state);
    }
    state.receipts.push({ key, intent, receipt });
    return structuredClone(receipt);
  }

  pause(reason = "Paused by the human"): void {
    if (this.state.floor !== "paused") this.state.pausedFrom = this.state.floor;
    this.state.floor = "paused";
    this.state.pauseReason = reason;
  }

  resume(): void {
    if (this.busy || this.state.floor !== "paused") return;
    this.state.floor = this.state.pausedFrom ?? "human";
    this.state.pausedFrom = null;
    delete this.state.pauseReason;
    this.state.budget = emptyBudget();
  }

  private agentFor(id: string): Agent | undefined {
    const { agents, runAgent } = this.runtime;
    return (agents && Object.hasOwn(agents, id) ? agents[id] : undefined) ?? runAgent;
  }

  /** Run no more than one agent. There is no autonomous background loop. */
  async step(): Promise<string | null> {
    if (this.busy || this.state.floor !== "table") return null;
    const limit = this.limitReached(this.state.budget);
    if (limit) {
      this.pause(limit);
      return null;
    }

    const draft = structuredClone(this.state);
    draft.invitations = draft.invitations.filter((invite) => invite.sceneRevision === draft.sceneRevision);
    const request = draft.pending[0];
    const narrating = !request && !!draft.narration;
    const wake = request || narrating ? undefined : draft.wakes.shift();
    const invitation = request || narrating || wake ? undefined : draft.invitations.shift();
    const actor = request ? draft.participants.find(({ participant }) => participant.role === "gm")
      : narrating ? draft.participants.find(({ participant }) => participant.role === "narrator")
        : findParticipant(draft, wake?.character ?? invitation?.character ?? "");
    if (!actor) {
      settleFloor(draft);
      this.state = draft;
      return null;
    }
    if (invitation) draft.guest = invitation.character;
    const { participant } = actor;
    const agent = this.agentFor(participant.id);
    if (!agent) {
      if (request?.intent.kind === "wait") {
        draft.pending.shift();
        settleFloor(draft);
        this.state = draft;
        return null;
      }
      this.pause("No agent is configured for the next activation");
      return null;
    }

    const narrator = draft.participants.find(({ participant }) => participant.role === "narrator");
    const narrationEnabled = narrator !== undefined && this.agentFor(narrator.participant.id) !== undefined;
    const dispatch = new RoleDispatch(draft, participant, this.system, this.runtime.random ?? Math.random, (roll) => {
      // The draw is irrevocable even if the GM's consequences and deliveries are rolled back.
      const check = this.state.checks.find(({ id }) => id === roll.check);
      if (check?.status !== "accepted") throw new Error("Roll has no committed check acceptance");
      this.state.rolls.push(structuredClone(roll));
      check.status = "rolled";
    }, this.runtime.durableDiceRoll ?? ((requestId, id, produce) => Promise.try(() => {
      // Bind the draw to live state, not to consequences that may roll back.
      const rolls = this.state.pendingDiceRolls ??= [];
      const existing = rolls.find((entry) => entry.requestId === requestId && entry.roll.id === id);
      if (existing) return existing.roll;
      const roll = produce();
      rolls.push({ requestId, roll });
      return roll;
    })), request, this.runtime.durableRoll, narrationEnabled);
    const checkId = request?.intent.kind === "check_response" ? request.intent.id : undefined;
    const relatedCheck = checkId ? draft.checks.find((check) => check.id === checkId) : undefined;
    const resumedBy = wake && actor.inbox.find(({ id }) => id === wake.delivery);
    const clarifying = isClarification(draft, request);
    const activationData = {
      actor: structuredClone(participant),
      sceneRevision: draft.sceneRevision,
      request: request && structuredClone(request),
      narration: narrating || clarifying ? structuredClone(draft.narration) : undefined,
      clarifying,
      resumedBy: structuredClone(resumedBy),
      resumedRequest: resumedBy && structuredClone(draft.requests.find(({ id, from }) =>
        id === resumedBy.request && from === participant.id)),
      relatedCheck: structuredClone(relatedCheck),
      checkAttempt: relatedCheck && structuredClone(draft.requests.find(({ id }) => id === relatedCheck.originalRequest)),
      inbox: structuredClone(actor.inbox.slice(actor.read)),
      recent: structuredClone(actor.inbox.slice(Math.max(0, actor.read - 30), actor.read)),
      memory: [...actor.memory],
      checks: structuredClone(draft.checks.filter((check) => check.character === participant.id && check.status === "offered")),
      introduction: this.system.introduction(participant.role),
      tools: [...availableTools(participant, this.system, clarifying)],
    };
    actor.read = actor.inbox.length;
    this.busy = true;
    const result = await this.runActivation(draft, agent, dispatch, activationData);
    this.busy = false;

    if (result.reason) {
      // Roll back the draft's game effects, not the work already charged.
      this.state.budget = { ...draft.budget };
      if (!this.state.pausedFrom) this.pause(result.reason);
    } else {
      if (request) {
        draft.pending.shift();
        delete draft.pendingDiceRolls;
      }
      settleFloor(draft);
      if (this.state.pausedFrom) {
        draft.pausedFrom = draft.floor === "paused" ? this.state.pausedFrom : draft.floor;
        draft.floor = "paused";
        draft.pauseReason = this.state.pauseReason;
      }
      this.state = draft;
      const after = this.limitReached(draft.budget);
      if (draft.floor === "table" && after) this.pause(after);
    }

    this.runtime.onActivation?.({
      actor: participant.id, trigger: request ? "request" : narrating ? "narration" : wake ? "reply" : "invitation",
      requestId: request?.id ?? resumedBy?.request ?? activationData.narration?.observations[0]?.request,
      outcome: result.reason ? "paused" : "committed", elapsedMs: result.elapsedMs,
      ...(result.budgetPause && { budgetPause: result.budgetPause }),
      calls: result.calls, tokens: result.tokens,
    });
    return participant.id;
  }

  private limitReached(budget: TableState["budget"]): string | undefined {
    if (budget.activations >= this.limits.activations) return "Exchange activation budget reached";
    if (budget.calls >= this.limits.calls) return budgetPauseReasons.calls;
    if (budget.tokens >= this.limits.tokens) return budgetPauseReasons.tokens;
    if (budget.elapsedMs >= this.limits.elapsedMs) return budgetPauseReasons.time;
  }

  private async runActivation(
    draft: TableState, agent: Agent, dispatch: RoleDispatch,
    data: Omit<Activation, "call" | "replayRead" | "reportTokens" | "signal" | "remainingTokens" | "preflightTokens">,
  ) {
    const started = performance.now();
    const controller = new AbortController();
    const budget = draft.budget;
    const initialCalls = budget.calls;
    const initialTokens = budget.tokens;
    const tokenLimit = this.limits.tokens;
    const remainingMs = this.limits.elapsedMs - budget.elapsedMs;
    let reason: string | undefined;
    let budgetPause: BudgetPause | undefined;
    let active = true;
    let acceptingCalls = true;
    let freshCallsStarted = false;
    let replayedReads = 0;
    let stop: (() => void) | undefined;
    let toolQueue = Promise.resolve();
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const cancelledTool = stopped.then(() => rejected(reason ?? "Activation is no longer accepting tools"));

    const halt = (why: string) => {
      reason ??= why;
      controller.abort();
      stop?.();
    };
    const pauseForBudget = (limit: BudgetPause) => {
      if (!reason) budgetPause = limit;
      halt(budgetPauseReasons[limit]);
    };
    const callTool = async (tool: unknown, mode: "fresh" | "replay"): Promise<ToolResult> => {
      if (!active || reason || dispatch.ended) return rejected("Activation is no longer accepting tools");
      if (performance.now() - started >= remainingMs) pauseForBudget("time");
      if (reason) return rejected(reason);
      try {
        return await dispatch.call(tool, () => active && !reason && performance.now() - started < remainingMs, mode);
      } catch {
        if (active && !reason) halt("A Table tool failed");
        return rejected("A Table tool failed");
      }
    };
    const queueTool = (tool: unknown, mode: "fresh" | "replay") => {
      // Later calls must see the result of an earlier durable roll before they can act.
      const result = toolQueue.then(() => callTool(tool, mode));
      toolQueue = result.then(() => undefined);
      return Promise.race([result, cancelledTool]);
    };
    const activation: Activation = {
      ...data,
      signal: controller.signal,
      call: (tool) => {
        if (!active || !acceptingCalls || reason || dispatch.ended) {
          return Promise.resolve(rejected("Activation is no longer accepting tools"));
        }
        freshCallsStarted = true;
        if (budget.calls >= this.limits.calls) {
          pauseForBudget("calls");
          return cancelledTool;
        }
        budget.calls++;
        return queueTool(tool, "fresh");
      },
      replayRead: (tool) => {
        if (!active || !acceptingCalls || reason || dispatch.ended || freshCallsStarted) {
          return Promise.resolve(rejected("Activation is no longer accepting checkpoint reads"));
        }
        if (replayedReads >= checkpointReadLimit) return Promise.resolve(rejected("Checkpoint read limit reached"));
        replayedReads++;
        return queueTool(tool, "replay");
      },
      get remainingTokens() { return tokenLimit - budget.tokens; },
      preflightTokens: (estimate) => {
        if (!active || reason) return false;
        if (!Number.isSafeInteger(estimate) || estimate < 0) halt("Agent reported invalid token estimate");
        else if (estimate > tokenLimit - budget.tokens) pauseForBudget("tokens");
        return !reason;
      },
      reportTokens: (tokens) => {
        if (!active || reason) return false;
        if (!Number.isSafeInteger(tokens) || tokens < 0) {
          halt("Agent reported invalid token usage");
          return false;
        }
        budget.tokens += tokens;
        if (budget.tokens > tokenLimit) pauseForBudget("tokens");
        return !reason;
      },
    };
    const timer = setTimeout(() => pauseForBudget("time"), remainingMs);
    const play = async () => {
      await agent(activation);
      acceptingCalls = false;
      await toolQueue;
    };
    try {
      await Promise.race([Promise.resolve().then(play), stopped]);
      if (performance.now() - started >= remainingMs) pauseForBudget("time");
      reason ??= dispatch.finish();
    } catch (error) {
      if (error instanceof ExchangeTokenBudgetExhausted) {
        pauseForBudget(performance.now() - started >= remainingMs ? "time" : "tokens");
      } else if (error instanceof TemporaryProviderUnavailable) {
        if (performance.now() - started >= remainingMs) pauseForBudget("time");
        reason ??= temporaryProviderPause;
      } else {
        reason ??= "Agent activation failed";
      }
    } finally {
      active = false;
      clearTimeout(timer);
    }
    const elapsedMs = performance.now() - started;
    budget.activations++;
    budget.elapsedMs += elapsedMs;
    return { reason, budgetPause, elapsedMs, calls: budget.calls - initialCalls, tokens: budget.tokens - initialTokens };
  }
}

export async function openTable(options: OpenTableOptions): Promise<Table> {
  const system = await resolveSystem(options.system, options.packageDirectories);
  const participants = options.participants.map((participant) => participantInput.parse(participant));
  if (new Set(participants.map(({ id }) => id)).size !== participants.length
    || participants.filter(({ role }) => role === "gm").length !== 1
    || participants.filter(({ controller }) => controller === "human").length !== 1
    || participants.filter(({ role }) => role === "narrator").length > 1) {
    throw new Error("Table needs unique participants, one GM, one human character and at most one Narrator");
  }
  const state: TableState = {
    version: 1, system: { id: system.id, version: system.version }, participants: [],
    world: options.world ?? "", sceneRevision: 0, nextId: 1,
    worldMemory: { namespace: crypto.randomUUID(), notes: [] },
    pending: [], requests: [], invitations: [], wakes: [], guest: null, handoff: false,
    floor: "human", pausedFrom: null, budget: emptyBudget(), receipts: [], checks: [], rolls: [],
  };
  for (const participant of participants) addParticipant(state, participant);
  return new Table(state, system, options);
}

/** Load a snapshot from trusted daemon storage. Routes must not accept client-supplied state. */
export async function restoreTable(
  state: TableState, options: RuntimeOptions & { packageDirectories?: readonly string[] } = {},
): Promise<Table> {
  if (state.version !== 1) throw new Error("Unsupported Table state version");
  const system = await resolveSystem(state.system.id, options.packageDirectories);
  if (state.system.version !== system.version) throw new Error("Saved Table system version is incompatible");
  const restored = structuredClone(state);
  restored.worldMemory ??= { namespace: crypto.randomUUID(), notes: [] };
  for (const record of restored.participants) bindPrivateMemory(record);
  return new Table(restored, system, options);
}
