import { judge } from "./statistics.ts";
import type { Side } from "./protocol.ts";

/** Measures one side for about `sliceNs`, giving its typical time per run, in nanoseconds. */
export type Measure = (sliceNs: number) => Promise<number>;

/** A subject × scenario, measured on the base (A), a second copy of the base (A′) and the head (B). */
export interface Pair extends Record<Side, Measure> {
  /** Each earlier process's rounds, which count towards stopping but aren't returned. */
  prior: Round[][];
}

export type Round = Record<Side, number>;

export interface ScheduleOptions {
  budgetNs: number;
  sliceNs: number;
  /** Rounds each process measures of a pair before it can stop early, rounded up to whole cycles. */
  minRounds: number;
  maxRounds: number;
  floor: number;
  earlyStop: boolean;
  now(): number;
  random(): number;
}

/**
 * The order of the sides in each round of a cycle. Over a cycle, each side
 * takes each position twice and follows each other side twice within a round,
 * and, where a pair's rounds run back to back, follows itself twice between rounds.
 */
export const CYCLE: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [2, 1, 0],
  [0, 2, 1],
  [1, 0, 2],
  [2, 0, 1],
  [1, 2, 0]
];

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function isClear(processes: Round[][], floor: number): boolean {
  return judge(processes, floor, CYCLE.length, 1).verdict !== "inconclusive";
}

/**
 * Measures every pair in rounds of one slice per side, the sides shuffled once
 * and then ordered round by round through `CYCLE`, so that drift, and whatever
 * one slice leaves for the next, land evenly on each side. Each visit to a pair
 * measures a whole cycle of rounds, so the order of the sides balances out in
 * every pair measured, and the pairs that earlier processes measured are
 * visited first, so that their verdicts can be checked across processes. A
 * pair stops once its verdict over its prior and new rounds is clear, and each
 * process agrees with it, after `minRounds` of its own, or at `maxRounds` of
 * its own. The pairs left share what remains of the budget, which can run over
 * by the cycle under way. Returns each pair's new rounds, in the order given.
 */
export async function interleave(pairs: Pair[], options: ScheduleOptions): Promise<Round[][]> {
  const { budgetNs, sliceNs, minRounds, maxRounds, floor, earlyStop, now, random } = options;
  const sides = shuffled<Side>(["a", "b", "aPrime"], random);
  const measured = new Map(pairs.map((pair) => [pair, [] as Round[]]));
  const start = now();
  const hasTimeLeft = () => now() - start < budgetNs;
  const isDone = (pair: Pair) => {
    const rounds = measured.get(pair)!;
    return rounds.length >= maxRounds || (earlyStop && rounds.length >= minRounds && isClear([...pair.prior, rounds], floor));
  };
  const measuredBefore = ({ prior }: Pair) => prior.some((rounds) => rounds.length > 0);
  const priorFirst = (active: Pair[]) => [
    ...shuffled(active.filter(measuredBefore), random),
    ...shuffled(active.filter((pair) => !measuredBefore(pair)), random)
  ];

  let active = pairs;
  while (active.length > 0 && hasTimeLeft()) {
    for (const pair of priorFirst(active)) {
      if (!hasTimeLeft()) break;
      const rounds = measured.get(pair)!;
      do {
        const round: Partial<Round> = {};
        for (const position of CYCLE[rounds.length % CYCLE.length]) {
          round[sides[position]] = await pair[sides[position]](sliceNs);
        }
        rounds.push(round as Round);
      } while (rounds.length % CYCLE.length !== 0 && rounds.length < maxRounds);
    }
    active = active.filter((pair) => !isDone(pair));
  }
  return pairs.map((pair) => measured.get(pair)!);
}
