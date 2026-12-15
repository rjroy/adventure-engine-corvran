import { z } from "zod";
import { diceGroup, diceModifier, diceRollId, type Tool } from "./protocol";

export type DiceCall = Extract<Tool, { name: "roll_dice" }>;
const groupSpec = diceGroup.extend({ modifier: diceModifier.default(0) });
type GroupSpec = z.infer<typeof groupSpec>;

// Persist both the canonical specification and the faces, not derived totals.
export const diceRollRecord = z.strictObject({
  id: diceRollId,
  groups: z.array(groupSpec).min(1).max(8),
  faces: z.array(z.array(z.number().int().min(1).max(1000)).min(1).max(20)).min(1).max(8),
}).refine(({ groups, faces }) => groups.length === faces.length
  && groups.reduce((count, group) => count + group.count, 0) <= 64
  && groups.every(({ count, sides }, index) => faces[index].length === count
    && faces[index].every((face) => face <= sides)), "Invalid auxiliary die faces");
export type DiceRollRecord = z.infer<typeof diceRollRecord>;
export type DurableDiceRoll = (requestId: string, rollId: string, produce: () => DiceRollRecord) => Promise<DiceRollRecord>;

export function diceSpec({ groups }: DiceCall): GroupSpec[] {
  return groups.map((group) => groupSpec.parse(group));
}

export function sameDiceSpec(left: GroupSpec[], right: GroupSpec[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function drawFace(random: () => number, sides: number): number {
  const draw = random();
  if (!Number.isFinite(draw) || draw < 0 || draw >= 1) throw new Error("Random draw must be in [0, 1)");
  return Math.floor(draw * sides) + 1;
}

export interface DiceRoll {
  id: string;
  groups: { label?: string; sides: number; faces: number[]; modifier: number; total: number }[];
  total: number;
}

export function diceResult({ id, groups, faces }: DiceRollRecord): DiceRoll {
  const results = groups.map(({ label, sides, modifier }, index) => ({
    label, sides, modifier, faces: [...faces[index]],
    total: faces[index].reduce((sum, face) => sum + face, modifier),
  }));
  return { id, groups: results, total: results.reduce((sum, group) => sum + group.total, 0) };
}

function widest(min: number, max: number) {
  return String(min).length > String(max).length ? min : max;
}

/** Bound the encoded receipt without drawing. For signed totals the minimum
 * can have a wider decimal representation than the maximum. */
export function diceReservation(call: DiceCall): DiceRoll {
  const groups = diceSpec(call);
  const faces = groups.map(({ count, sides }) => Array<number>(count).fill(sides));
  const result = diceResult({ id: call.id, groups, faces });
  const min = groups.map(({ count, modifier }) => count + modifier);
  result.total = widest(min.reduce((sum, total) => sum + total, 0), result.total);
  result.groups.forEach((group, index) => { group.total = widest(min[index], group.total); });
  return result;
}
