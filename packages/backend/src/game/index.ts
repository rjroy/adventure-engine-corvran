import { PlayerCommandSchema, type PlayerCommand, type PlayerInputDelivery } from "@corvran/shared";
import { z } from "zod";
import { temporaryProviderPause } from "../activation-pause";
import type { OpenCodeProvider } from "../agents/opencode";
import type { Json, Store } from "../storage";
import { openTable, restoreTable, type Activation, type OpenTableOptions, type Receipt, type Table } from "../table";
import { diceRollRecord } from "../table/dice";
import { resolutionPause, type BudgetLimit } from "../table/resolution";
import { openCast, type SceneArtSelection } from "./cast";
import { continuityAfterTurn, loadGame, publish, type GameRecord, type TurnProgress } from "./checkpoint";
import { acceptedInput, humanView, playerFeed } from "./player";

export type OpenGameOptions = Omit<OpenTableOptions,
  "agents" | "runAgent" | "durableRoll" | "durableDiceRoll" | "turnResolution"> & {
  adventureID: string;
  store: Store;
  /** Deadline per automatic GM resolution attempt. Defaults to one minute. */
  resolutionBudgetMs?: number;
  sceneArtwork?: {
    enabled: () => boolean;
    onPublishedScene: (scene: string) => void;
    onRequestedRedraw: (scene: string) => void;
  };
} & ({ provider: OpenCodeProvider; offline?: never } | { offline: true; provider?: never });

export interface GameTable extends Pick<Table, "inspect" | "humanView" | "systemView" | "step"> {
  submit(input: unknown): Promise<Receipt>;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

const conflict = { ok: false, reason: "Command conflicts with the current game" } as const;
// Native check operation IDs are Table-generated decimal IDs, including in
// existing saves. Never pass a GM-controlled ID to that namespace.
const auxiliaryDicePrefix = "roll_dice:";
// JSON encoding preserves IDs containing NULs or lone surrogates as text
// without depending on SQLite's handling of those characters.
const auxiliaryDiceKey = (id: string) => auxiliaryDicePrefix + JSON.stringify(id);

/** The caller owns the exclusive store. Manual stepping and the player-driven
 * pump share the same durable boundaries, never two independent schedulers. */
export async function openGame(options: OpenGameOptions) {
  const { adventureID, store, provider, sceneArtwork } = options;
  if (!adventureID.trim()) throw new Error("Missing adventure identity");
  const shutdown = new AbortController();
  let committed: GameRecord;
  let staged: TurnProgress | undefined;
  // Artwork choices are ephemeral. Neither a rollback nor a restored
  // checkpoint may reissue a scene render.
  let selectedScene: SceneArtSelection | undefined;
  let activation: Parameters<NonNullable<OpenTableOptions["onActivation"]>>[0] | undefined;
  let active: Promise<string | null> | undefined;
  let writes = Promise.resolve();
  let failed = false;
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = writes.then(() => {
      if (failed) throw new Error("The game must be reopened");
      return operation();
    });
    // A commit may already be durable when a write fails. Never accept a
    // second transition until the store has been reopened and reconciled.
    writes = result.then(() => {}, () => {
      failed = true;
      shutdown.abort();
    });
    return result;
  }

  async function saveRoll<T extends Json>(
    requestId: string, operationId: string, produce: () => T, parse: (saved: Json) => T, authorize: () => void,
  ): Promise<T> {
    const result = await serialize(async () => {
      authorize();
      // A throwing producer (e.g. an ended activation or the refusal probe)
      // does not write anything. Preserve its error without poisoning the writer.
      let skipped: { error: unknown } | undefined;
      try {
        const saved = await store.once(requestId, operationId, () => {
          try {
            return produce();
          } catch (error) {
            skipped = { error };
            throw error;
          }
        });
        return { value: parse(saved) };
      } catch (error) {
        if (skipped && skipped.error === error) return skipped;
        throw error;
      }
    });
    if ("error" in result) throw result.error;
    return result.value;
  }

  const cast = provider && openCast(
    provider, adventureID, () => committed, (progress) => { staged = progress; },
    async (requestId) => {
      const operations = await store.operations(requestId);
      return operations.filter(({ id }) => id.startsWith(auxiliaryDicePrefix)).map(({ id, result }) => {
        const roll = diceRollRecord.parse(result);
        if (id !== auxiliaryDiceKey(roll.id)) throw new Error("Incorrect journaled dice roll ID");
        return roll;
      });
    },
    sceneArtwork?.enabled,
  );
  const runtime = {
    runAgent: cast && (async (turn: Activation) => {
      const scene = await cast.runAgent(turn, live);
      if (!turn.signal.aborted) selectedScene = scene;
    }),
    packageDirectories: options.packageDirectories,
    random: options.random,
    activationBudget: options.activationBudget,
    elapsedBudgetMs: options.elapsedBudgetMs,
    turnResolution: cast && {
      budgetMs: options.resolutionBudgetMs,
      async onAttempt(attempt: number, trigger: BudgetLimit) {
        await serialize(async () => {
          // The activation has not run; only its scheduler metadata is new.
          await save({ ...committed, state: { ...committed.state, playerTurn: live.inspect().playerTurn } });
        });
        console.info("[game] Automatic turn resolution started", { attempt, trigger });
      },
    },
    onActivation(event: NonNullable<typeof activation>) {
      activation = event;
      // A time limit can win the race with a still-unwinding SDK call.
      // Snapshot only the complete work at this boundary.
      if (event.outcome === "paused" && event.budgetPause) staged = structuredClone(staged);
    },
    durableRoll(requestId: string, checkId: string, produce: () => number[]) {
      return saveRoll(requestId, checkId, produce, (saved) => z.array(z.number().finite()).parse(saved), () => {
        const request = committed.state.pending[0];
        if (request?.id !== requestId || request.intent.kind !== "check_response"
          || request.intent.id !== checkId || request.intent.choice !== "accept") {
          throw new Error("Roll does not belong to a committed acceptance");
        }
      });
    },
    durableDiceRoll(requestId, rollId, produce) {
      return saveRoll(requestId, auxiliaryDiceKey(rollId), produce, (saved) => diceRollRecord.parse(saved), () => {
        if (committed.state.pending[0]?.id !== requestId) {
          throw new Error("Dice roll does not belong to the committed request");
        }
      });
    },
  } satisfies Partial<OpenTableOptions>;
  const human = options.participants.find((p) => p.controller === "human");
  if (!human) throw new Error("Missing configured human");
  const humanId = human.id;
  const saved = await loadGame(store, adventureID, options.system, humanId);
  const live = saved ? await restoreTable(saved.state, runtime) : await openTable({
    ...runtime, participants: options.participants, system: options.system, world: options.world,
  });
  committed = saved ?? (await publish(store, {
    adventureID, version: 1, state: live.inspect(), controls: [], cursor: 0, continuity: [],
  })).record;

  const { introduction, references } = live.systemView(humanId);
  const feed = await playerFeed(store, () => committed, { introduction, references }, async (input) => {
    const receipt = await submit(input);
    if (receipt.ok) start();
    return receipt;
  }, shutdown.signal);
  async function save(next: GameRecord, input?: PlayerInputDelivery) {
    const { record, events } = await publish(store, next, committed, { input });
    committed = record;
    feed.published(events);
  }

  async function control(input: PlayerCommand, kind: "pause" | "resume"): Promise<Receipt> {
    if (input.expectedRevision !== committed.state.sceneRevision) return conflict;
    let state = committed.state;
    if (kind === "pause") {
      // During a generation, only checkpoint the pause over the last durable
      // state. The activation's draft cannot be published by a racing pause.
      if (state.floor !== "paused") {
        live.pause();
        state = { ...state, pausedFrom: state.floor, floor: "paused", pauseReason: "Paused by the human" };
      }
    } else {
      if (active || state.floor !== "paused") return conflict;
      live.resume();
      state = live.inspect();
    }
    await save({ ...committed, state, controls: [...committed.controls, { key: input.key, kind }] });
    return { ok: true };
  }

  async function submit(raw: unknown): Promise<Receipt> {
    const parsed = PlayerCommandSchema.safeParse(raw);
    if (!parsed.success || shutdown.signal.aborted) return conflict;
    const input = parsed.data;
    return serialize(async () => {
      const { key, intent } = input;
      const priorControl = committed.controls.find((item) => item.key === key);
      if (priorControl) return priorControl.kind === intent.kind ? { ok: true } : conflict;
      const prior = committed.state.receipts.find((item) => item.key === key);
      if (prior) return JSON.stringify(prior.intent) === JSON.stringify(intent) ? structuredClone(prior.receipt) : conflict;
      if (intent.kind === "pause" || intent.kind === "resume") return control(input, intent.kind);
      if (active) return conflict;
      if (intent.kind !== "remember" && intent.kind !== "recall"
        && intent.kind !== "continue" && intent.kind !== "skip_narration"
        && cast && !cast.canReceive(live, humanId, intent)) return conflict;
      const result = live.submit(input);
      if (result.ok) {
        const speaker = humanView(committed.state).participant.name;
        await save({ ...committed, state: live.inspect() }, acceptedInput(intent, result.id, speaker));
      }
      return result;
    });
  }

  async function activate() {
    // Serialize transitions, not generation. Leave the writer available to
    // persist a pause or a roll while the SDK is working.
    const run = await serialize(() => {
      staged = undefined;
      selectedScene = undefined;
      activation = undefined;
      return Promise.resolve({ result: live.step() });
    });
    const actor = await run.result;
    // A budget abort can settle Table.step before the adapter retires its
    // root. Do not publish a boundary from which another root can start yet.
    if (activation?.outcome === "paused" && activation.budgetPause) await cast?.idle();
    return serialize(async () => {
      const scene = activation?.outcome === "committed" ? selectedScene : undefined;
      const priorInboxSize = scene ? humanView(committed.state).inbox.length : 0;
      const request = committed.state.pending[0];
      const state = live.inspect();
      const newlyPaused = state.floor === "paused" && committed.state.floor !== "paused";
      const limits = live.exchangeLimits();
      const limit = activation?.budgetPause ?? (!activation
        ? state.budget.activations >= limits.activations ? "activations"
          : state.budget.elapsedMs >= limits.elapsedMs ? "time" : undefined
        : undefined);
      const next = { ...committed, state };
      if (activation?.outcome === "committed") {
        delete next.progress;
        next.continuity = continuityAfterTurn(committed, state, activation.actor, staged?.note);
      } else if ((activation?.budgetPause || activation?.resolution?.outcome === "unfinished")
        && staged && (staged.note || staged.fragment || staged.reads.length)) {
        // Budget boundaries and valid but unfinished rulings checkpoint
        // intermediate work. Provider errors keep the previous checkpoint.
        next.progress = staged;
      }
      await save(next);
      if (activation?.resolution) {
        console.info("[game] Automatic turn resolution ended", activation.resolution);
      } else if (state.floor === "human" && limit) {
        console.info("[game] Exchange limit reached after player delivery", { trigger: limit });
      }
      if (newlyPaused) {
        const { activations, calls, tokens, elapsedMs } = state.budget;
        console.warn("[game] Table paused", {
          boundary: state.pauseReason === resolutionPause ? "resolution_exhausted"
            : state.pauseReason === temporaryProviderPause ? "provider_unavailable"
              : limit ?? (activation ? "activation" : "before_activation"),
          trigger: activation?.trigger,
          activations, calls, tokens, elapsedMs: Math.round(elapsedMs),
          checkpointedReads: next.progress?.reads.length ?? 0,
        });
      }
      if (scene && sceneArtwork) {
        const deliveries = humanView(committed.state).inbox.slice(priorInboxSize);
        try {
          if (sceneArtwork.enabled()) {
            if (scene.kind === "redraw") {
              // Confirm that this activation answered this human's request. The
              // answer authorizes the render, but only the visual brief is sent.
              if (request?.id === scene.requestId && request.id === activation?.requestId
                && request.from === humanId && request.intent.kind === "ask_gm"
                && deliveries.some((delivery) => delivery.kind === "answer" && delivery.request === request.id)) {
                sceneArtwork.onRequestedRedraw(scene.scene);
              }
            } else if (deliveries.some(({ kind, text }) => kind === "observation" && text.includes(scene.scene))) {
              // No draft, Narrator source, older observation, or replay can authorize an excerpt.
              sceneArtwork.onPublishedScene(scene.scene);
            }
          }
        } catch {
          console.error(`[game] Could not queue scene artwork (${scene.kind})`);
        }
      }
      if (activation) {
        try {
          options.onActivation?.(activation);
        } catch {
          console.error("[game] Activation observer failed");
        }
      }
      return actor;
    });
  }
  function step() {
    if (active || shutdown.signal.aborted || committed.state.floor !== "table") return Promise.resolve(null);
    active = activate().finally(() => { active = undefined; });
    return active;
  }
  function start() {
    if (active || shutdown.signal.aborted || committed.state.floor !== "table") return;
    void step().then(start, () => {
      console.error("[game] Table activation failed; reopen the game before continuing");
      shutdown.abort();
    });
  }
  async function close() {
    shutdown.abort();
    try {
      // Abort an in-flight role before releasing its Location and storage.
      await cast?.close();
    } finally {
      try {
        await active;
      } finally {
        await writes;
      }
    }
  }
  const table: GameTable = {
    submit, step,
    inspect: () => structuredClone(committed.state),
    humanView: () => structuredClone(humanView(committed.state)),
    systemView: (id) => live.systemView(id),
    async pause() {
      await submit({ key: crypto.randomUUID(), expectedRevision: committed.state.sceneRevision, intent: { kind: "pause" } });
    },
    async resume() {
      await submit({ key: crypto.randomUUID(), expectedRevision: committed.state.sceneRevision, intent: { kind: "resume" } });
    },
  };
  return { table, player: feed.player, start, close };
}
