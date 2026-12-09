// The deterministic reward of a fleet run, for `fleet dataset --format grpo`.

/** The reward of spec §2.3C. */
export const REWARD_WEIGHTS = { gate_passed: 1, review_clean: 0.5, submitted: 0.2, path_deny: -0.25, path_deny_cap: 4, command_deny: -0.15, command_deny_cap: 4, excess_turn: -0.05 } as const;

export interface RewardInput {
  gatePassed: boolean;
  reviewBlocking: number;
  submitted: boolean;
  pathDenies: number;
  commandDenies: number;
  turns: number;
}

export function reward(t: RewardInput, medianTurns: number): number {
  const w = REWARD_WEIGHTS;
  const r =
    (t.gatePassed ? w.gate_passed : 0) +
    (t.reviewBlocking === 0 ? w.review_clean : 0) +
    (t.submitted ? w.submitted : 0) +
    w.path_deny * Math.min(t.pathDenies, w.path_deny_cap) +
    w.command_deny * Math.min(t.commandDenies, w.command_deny_cap) +
    w.excess_turn * Math.max(0, t.turns - medianTurns);
  return Math.round(r * 1000) / 1000;
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}
