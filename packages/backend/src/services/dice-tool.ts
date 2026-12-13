export interface RollDiceInput {
  groups: Array<{ n: number; d: number; label?: string }>;
  modifier?: number;
  threshold?: number;
}

export interface RollDiceOutput {
  groups: Array<{ label?: string; rolls: number[] }>;
  modifier: number;
  total: number;
  threshold?: number;
  met?: boolean;
}

/**
 * Rolls caller-validated dice groups and returns the individual rolls and total.
 */
export function rollDice(
  input: RollDiceInput,
  random: () => number = Math.random,
): RollDiceOutput {
  const modifier = input.modifier ?? 0;
  let total = modifier;

  const groups = input.groups.map((group) => {
    const rolls: number[] = [];
    for (let i = 0; i < group.n; i++) {
      const roll = Math.floor(random() * group.d) + 1;
      rolls.push(roll);
      total += roll;
    }

    const outputGroup: { label?: string; rolls: number[] } = { rolls };
    if (group.label !== undefined) {
      outputGroup.label = group.label;
    }
    return outputGroup;
  });

  const result: RollDiceOutput = { groups, modifier, total };

  if (input.threshold !== undefined) {
    result.threshold = input.threshold;
    result.met = total >= input.threshold;
  }

  return result;
}
