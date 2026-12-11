import type { Round } from "./scheduler.ts";

/**
 * Statistics for comparing two sides. Ratios are handled as natural logs, so a
 * slowdown and the matching speedup are the same distance from no difference.
 */

/** A mean in log space, and its 95% confidence interval. */
export interface Interval {
  estimate: number;
  low: number;
  high: number;
  n: number;
}

export interface Band {
  low: number;
  high: number;
}

export type Verdict = "improved" | "regressed" | "within noise" | "inconclusive";

const STUDENT_T_975 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12,
  2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042
];
const NORMAL_975 = 1.959963984540054;

function cornishFisherT(z: number, degreesOfFreedom: number): number {
  const terms = [
    (z ** 3 + z) / 4,
    (5 * z ** 5 + 16 * z ** 3 + 3 * z) / 96,
    (3 * z ** 7 + 19 * z ** 5 + 17 * z ** 3 - 15 * z) / 384,
    (79 * z ** 9 + 776 * z ** 7 + 1482 * z ** 5 - 1920 * z ** 3 - 945 * z) / 92160
  ];
  return terms.reduce((t, term, index) => t + term / degreesOfFreedom ** (index + 1), z);
}

function studentT975(degreesOfFreedom: number): number {
  return STUDENT_T_975[degreesOfFreedom - 1] ?? cornishFisherT(NORMAL_975, degreesOfFreedom);
}

export function meanInterval(values: number[]): Interval {
  const n = values.length;
  const estimate = values.reduce((sum, value) => sum + value, 0) / n;
  if (n < 2) return { estimate, low: -Infinity, high: Infinity, n };
  const variance = values.reduce((sum, value) => sum + (value - estimate) ** 2, 0) / (n - 1);
  const halfWidth = studentT975(n - 1) * Math.sqrt(variance / n);
  return { estimate, low: estimate - halfWidth, high: estimate + halfWidth, n };
}

/** How far apart A and A′ can measure: the noise floor, widened to cover A′/A's whole interval. B/A must lie beyond it to count as a change. */
export function noiseBand(aa: Interval, floor: number): Band {
  return { low: Math.min(-floor, aa.low), high: Math.max(floor, aa.high) };
}

/** The noise floor, widened only as far as A′/A's estimate, so a noisy A′ doesn't stretch it. B/A must lie inside it to count as within noise. */
export function withinNoiseBand(aa: Interval, floor: number): Band {
  return { low: Math.min(-floor, aa.estimate), high: Math.max(floor, aa.estimate) };
}

const isBounded = ({ low, high, n }: Interval) => n >= 2 && Number.isFinite(low) && Number.isFinite(high);

/**
 * Regressed or improved when B/A's interval lies wholly outside the A/A′ band,
 * within noise when wholly inside the floor widened to A′/A's estimate, and
 * inconclusive otherwise, or while either interval is unbounded.
 */
export function verdict(ba: Interval, aa: Interval, floor: number): Verdict {
  if (!isBounded(ba) || !isBounded(aa)) return "inconclusive";
  const band = noiseBand(aa, floor);
  if (ba.low > band.high) return "regressed";
  if (ba.high < band.low) return "improved";
  const quiet = withinNoiseBand(aa, floor);
  if (ba.low >= quiet.low && ba.high <= quiet.high) return "within noise";
  return "inconclusive";
}

export function logRatios(rounds: Round[], side: "b" | "aPrime"): number[] {
  return rounds.map((round) => Math.log(round[side] / round.a));
}

export interface Judgement {
  verdict: Verdict;
  ba: Interval;
  aa: Interval;
  /** B/A over each counted process's own rounds, in log space. */
  processes: number[];
  /** Whether a counted process's own B/A lies away from where the pooled rounds put it, so the verdict is inconclusive. */
  disagreement: boolean;
  /** Whether fewer processes measured a whole cycle than a verdict needs, so it is inconclusive. */
  tooFewProcesses: boolean;
}

function agreesWith(pooled: Verdict, aa: Interval, floor: number): (estimate: number) => boolean {
  const band = noiseBand(aa, floor);
  const quiet = withinNoiseBand(aa, floor);
  switch (pooled) {
    case "regressed":
      return (estimate) => estimate > band.high;
    case "improved":
      return (estimate) => estimate < band.low;
    case "within noise":
      return (estimate) => estimate >= quiet.low && estimate <= quiet.high;
    case "inconclusive":
      return () => true;
  }
}

/** A process's rounds up to the end of its last whole cycle, over which the order of the sides balances out. */
export function wholeCycles(rounds: Round[], cycleLength: number): Round[] {
  return rounds.slice(0, rounds.length - (rounds.length % cycleLength));
}

/**
 * The verdict over every process's whole cycles of rounds pooled, which holds
 * only where at least `processesNeeded` processes measured a whole cycle, and
 * each of those agrees: its own B/A estimate lies beyond the band for
 * regressed or improved, or inside the within-noise band. Rounds after a
 * process's last whole cycle are left out, since the order of the sides is
 * balanced only over a cycle. So a side that runs slow or fast throughout one
 * process, which A′ doesn't share, can't decide a verdict on its own, nor can
 * rounds whose order favours one side.
 */
export function judge(processes: Round[][], floor: number, cycleLength: number, processesNeeded: number): Judgement {
  const counted = processes.map((rounds) => wholeCycles(rounds, cycleLength)).filter((rounds) => rounds.length > 0);
  const pooled = counted.flat();
  const ba = meanInterval(logRatios(pooled, "b"));
  const aa = meanInterval(logRatios(pooled, "aPrime"));
  const pooledVerdict = verdict(ba, aa, floor);
  const estimates = counted.map((rounds) => meanInterval(logRatios(rounds, "b")).estimate);
  const disagreement = !estimates.every(agreesWith(pooledVerdict, aa, floor));
  const tooFewProcesses = counted.length < processesNeeded;
  return { verdict: disagreement || tooFewProcesses ? "inconclusive" : pooledVerdict, ba, aa, processes: estimates, disagreement, tooFewProcesses };
}

/** Whether A and A′, the same code, measured apart beyond the noise floor: the two sides affect each other. */
export function interactionBeyondNoise(aa: Interval, floor: number): boolean {
  return aa.low > floor || aa.high < -floor;
}

export function geometricMean(ratios: number[]): number {
  return Math.exp(ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length);
}

/** A simulated ratio repeats far inside the floor, so it has no interval: it is a change when it lies beyond the floor. */
export function simulatedVerdict(logRatio: number, floor: number): Verdict {
  if (logRatio > floor) return "regressed";
  if (logRatio < -floor) return "improved";
  return "within noise";
}
