import type { Round } from "./scheduler.ts";
import type { SimulatedCost } from "./simulation/callgrind.ts";
import type { Machine, RuntimeName } from "./runtime.ts";
import type { SubjectLoad, WorkCounts } from "./subjects/types.ts";

/** The base (A), a second copy of the base (A′), and the head (B). */
export type Side = "a" | "aPrime" | "b";

export const SIDE_NAMES: Record<Side, string> = { a: "the base", aPrime: "the base's second copy", b: "the head" };

export const pairKey = (subject: string, scenario: string) => `${subject}\u0000${scenario}`;

/** How a worker measures by wall clock, interleaving the sides of each pair. */
export interface WallClockPlan {
  /** Each earlier process's rounds on this runtime, by pair key, so a pair stops on all of its rounds. */
  priorRounds: Record<string, Round[][]>;
  sliceNs: number;
  minRounds: number;
  maxRounds: number;
  floor: number;
  earlyStop: boolean;
  seed: number;
}

/** What the orchestrator asks one worker process to do. */
export interface WorkerPlan {
  sides: Record<Side, string>;
  /** Harness modules that don't load against the base, which A and A′ load from the base's own tooling instead. */
  ownCopies: string[];
  subjectIds: string[];
  /** Whether to sample allocation: once on each runtime is enough, since it doesn't vary between processes. */
  sampleAllocation: boolean;
  /** When this process stops measuring, as `Date.now()` milliseconds, counting its loading, checking and allocation sampling. Absent, it has no limit. */
  deadline?: number;
  /** Absent, the worker only pairs, checks and counts the scenarios, for simulation to measure. */
  wallClock?: WallClockPlan;
  output: string;
}

export interface MeasuredPair {
  subject: string;
  scenario: string;
  shortStream: boolean;
  /** The rounds this process measured. */
  rounds: Round[];
  counts: { a: WorkCounts; b: WorkCounts };
  /** Bytes allocated per run, where the runtime reports them. */
  heap?: { a: number; b: number };
}

/**
 * A subject or scenario that only one side has, that a side can't load or run
 * correctly, or that the budget ran out before.
 */
export interface Unpaired {
  subject: string;
  scenario?: string;
  reason: "new" | "removed" | "invalid" | "unmeasured";
  detail?: string;
}

/** A worker process that didn't finish, so its rounds are missing from the comparison. */
export interface FailedProcess {
  runtime: RuntimeName;
  process: number;
  detail: string;
}

export interface WorkerResult {
  runtime: RuntimeName;
  version: string;
  machine: Machine;
  pairs: MeasuredPair[];
  unpaired: Unpaired[];
  /** What a process measuring each paired subject alone needs to load, by subject id. */
  loads: Record<string, SubjectLoad>;
}

/** Each side's cost per run with optimisation on, after the longer of the two warm-up lengths both sides were read at. */
export interface SteadyStateCost {
  a: SimulatedCost;
  b: SimulatedCost;
  /** Why the readings aren't a steady state that agrees across both lengths, so the pair is judged with optimisation off. */
  unsteady?: string;
}

/** A pair measured by simulation, one process per side, with optimisation off, and again with it on when that differed beyond the floor. */
export interface SimulatedPair {
  subject: string;
  scenario: string;
  shortStream: boolean;
  cost: { a: SimulatedCost; b: SimulatedCost };
  optimised?: SteadyStateCost | { failure: string };
  counts: { a: WorkCounts; b: WorkCounts };
  heap?: { a: number; b: number };
}

export interface SimulationResult {
  version: string;
  valgrind: string;
  machine: Machine;
  /** The smallest difference treated as a change, as a log ratio, with optimisation off and on. */
  floor: number;
  optimisedFloor: number;
  pairs: SimulatedPair[];
  unpaired: Unpaired[];
}
