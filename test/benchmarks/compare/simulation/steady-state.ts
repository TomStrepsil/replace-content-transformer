import { SIDE_NAMES, type SteadyStateCost } from "../protocol.ts";
import { logRatio, simulatedRatio, type SimulatedCost } from "./callgrind.ts";

/** The windows measured at each warm-up length, whose median is that length's reading. */
export const WINDOWS_PER_READING = 5;
/**
 * The two warm-up lengths each side is read after, as multiples of its first
 * warm-up: long enough for TurboFan to have optimised what it will, which in
 * the Balanced Pair scenarios comes after a plateau that two shorter readings
 * can't tell from a steady state.
 */
const READ_AFTER = [32, 64];
/** How far a side's cost may move between the two warm-up lengths, as a log ratio, for it to have settled. */
const SETTLED = Math.log(1.02);
/** How far B/A may move between the two warm-up lengths, as a log ratio, for them to agree. */
const AGREEMENT = Math.log(1.01);

const FIRST_WARM_UP_CYCLES = 1e11;
const WINDOW_CYCLES = 1.5e9;
const MIN_FIRST_WARM_UP = 20;
const MAX_FIRST_WARM_UP = 1000;
const MAX_RUNS_PER_WINDOW = 10;

/** How a side is read: its warm-up lengths come from its first, and each of its windows counts `runsPerWindow` runs. */
export interface Schedule {
  firstWarmUp: number;
  runsPerWindow: number;
}

/** What a side's process measured at one warm-up length: the runs before it, and the median window's cost per run. */
export interface Reading {
  warmUp: number;
  cost: SimulatedCost;
}

const clamp = (value: number, least: number, most: number) => Math.min(most, Math.max(least, Math.round(value)));

/**
 * The schedule for both sides of a pair, from the base's cost of one run with
 * optimisation off. V8 tiers a function up once it has run enough, so a
 * scenario that does little in a run needs more runs: the first warm-up spans
 * the runs that cost `FIRST_WARM_UP_CYCLES` with optimisation off, and a
 * window the runs that cost `WINDOW_CYCLES`, each within bounds.
 */
export function scheduleFor(unoptimisedCycles: number): Schedule {
  return {
    firstWarmUp: clamp(FIRST_WARM_UP_CYCLES / unoptimisedCycles, MIN_FIRST_WARM_UP, MAX_FIRST_WARM_UP),
    runsPerWindow: clamp(WINDOW_CYCLES / unoptimisedCycles, 1, MAX_RUNS_PER_WINDOW)
  };
}

/** The runs before each reading, in order. */
export const warmUps = ({ firstWarmUp }: Schedule) => READ_AFTER.map((multiple) => firstWarmUp * multiple);

/**
 * A side's readings from the windows its process dumped, in order: each
 * reading is the window with the median cycles among its
 * `WINDOWS_PER_READING`, per run.
 */
export function readingsFrom(windows: SimulatedCost[], schedule: Schedule): Reading[] {
  const lengths = warmUps(schedule);
  if (windows.length !== lengths.length * WINDOWS_PER_READING) {
    throw new Error(`read ${windows.length} window(s) back from the callgrind output, not ${lengths.length * WINDOWS_PER_READING}`);
  }
  return lengths.map((warmUp, index) => {
    const reading = windows.slice(index * WINDOWS_PER_READING, (index + 1) * WINDOWS_PER_READING);
    const { instructions, cycles } = reading.toSorted((x, y) => x.cycles - y.cycles)[Math.floor(WINDOWS_PER_READING / 2)];
    return { warmUp, cost: { instructions: instructions / schedule.runsPerWindow, cycles: cycles / schedule.runsPerWindow } };
  });
}

const moved = (earlier: Reading, later: Reading) => logRatio({ a: earlier.cost, b: later.cost });

type PairSide = "a" | "b";

const change = (logRatio: number) => `${logRatio < 0 ? "fell" : "rose"} ${(Math.abs(Math.expm1(logRatio)) * 100).toFixed(1)}%`;

function unsettledSide(sides: Record<PairSide, Reading[]>): string | undefined {
  const side = (["a", "b"] as const).find((name) => Math.abs(moved(sides[name][0], sides[name][1])) > SETTLED);
  if (!side) return undefined;
  const [earlier, later] = sides[side];
  return `${SIDE_NAMES[side]}'s cost ${change(moved(earlier, later))} between ${earlier.warmUp} and ${later.warmUp} runs`;
}

/**
 * Each side's cost at the longer warm-up, with why the readings aren't a
 * steady state, if they aren't: a side whose cost moved beyond `SETTLED`
 * between the two warm-up lengths, or a B/A that moved beyond `AGREEMENT`.
 */
export function steadyState(a: Reading[], b: Reading[]): SteadyStateCost {
  const [earlier, later] = [0, 1].map((index) => Math.exp(logRatio({ a: a[index].cost, b: b[index].cost })));
  const unsteady =
    unsettledSide({ a, b }) ??
    (Math.abs(Math.log(later / earlier)) > AGREEMENT
      ? `B/A moved from ${simulatedRatio(earlier)} to ${simulatedRatio(later)} between ${a[0].warmUp} and ${a[1].warmUp} runs`
      : undefined);
  return { a: a[1].cost, b: b[1].cost, ...(unsteady && { unsteady }) };
}
