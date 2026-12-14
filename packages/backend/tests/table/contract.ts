import type { Request } from "../../src/table/index";
export type { Request } from "../../src/table/index";

export const actors = ["gm", "kael", "miriam", "caldris", "guard", "narrator"] as const;
export type Actor = (typeof actors)[number];
export type Character = Exclude<Actor, "gm" | "narrator">;

export type Intent =
  | { kind: "ask_gm" | "perform_action"; text: string }
  | { kind: "say"; text: string; to?: Character }
  | { kind: "wait" | "continue" }
  | { kind: "check_response"; id: string; choice: "negotiate" | "decline" | "accept"; text?: string };

export type Tool =
  | { name: "observe"; to: Character; text: string }
  | { name: "answer"; request: string; text: string }
  /** Propose an invitation. Only one character can be granted the floor at a time. */
  | { name: "invite"; character: Character }
  | { name: "advance_scene" | "handoff" }
  | { name: "remember"; text: string }
  | { name: "recall"; character: Character }
  | { name: "intent"; intent: Intent }
  | { name: "refuse"; request: string; reason: string }
  | { name: "offer_check"; request: string; difficulty: number; stakes: string }
  | { name: "roll_check"; id: string };

export interface Activation {
  request?: Request;
  inbox: readonly string[];
  memory: readonly string[];
  call: (tool: Tool) => Promise<{ ok: boolean; id?: string }>;
}

export type Script = (activation: Activation) => Promise<void>;

export interface View {
  inboxes: Record<Actor, readonly string[]>;
  memories: Record<Character, readonly string[]>;
  world: string;
  pending: readonly Request[];
  floor: "human" | "table" | "paused";
  pauseReason?: string;
  checks: ReadonlyArray<{ id: string; difficulty: number; stakes: string }>;
  rolls: ReadonlyArray<{ check: string; dice: ReadonlyArray<{ label: string; value: number }> }>;
}

export interface SystemView {
  introduction: string;
  tools: readonly string[];
  reference(kind: "player-rules" | "adversaries"): Promise<string | null>;
}

export interface TableDriver {
  /** Submit through the bound human controller, not through a simulated agent. */
  submit(intent: Intent, key?: string): Promise<{ ok: boolean }>;
  /** Perform at most one actual activation. Null means paused, waiting, or idle. */
  step(): Promise<Actor | null>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Trusted test audit, not an agent or browser capability. */
  inspect(): View;
  systemView(actor: Actor): Promise<SystemView>;
}

export interface PackageFixture {
  directory: string;
  id: string;
  version?: number;
  bootstrap?: string;
}

export interface DriverOptions {
  system: string;
  scripts?: Partial<Record<Actor, Script>>;
  activationBudget?: number;
  random?: () => number;
  packages?: readonly PackageFixture[];
}

export type OpenTable = (options: DriverOptions) => Promise<
  | { ok: true; table: TableDriver }
  | { ok: false; reason: string }
>;

export async function drain(table: TableDriver): Promise<Actor[]> {
  const turns: Actor[] = [];
  for (let i = 0; i < 12; i++) {
    const actor = await table.step();
    if (actor === null) return turns;
    turns.push(actor);
  }
  throw new Error("Table did not reach a pause, human turn, or idle boundary");
}
