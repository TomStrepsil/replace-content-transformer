import type { Round } from "./scheduler.ts";
import type { SimulatedCost } from "./simulation/callgrind.ts";
import type { Machine, RuntimeName } from "./runtime.ts";
import type { WorkCounts } from "./subjects/types.ts";

/** The base (A), a second copy of the base (A′), and the head (B). */
export type Side = "a" | "aPrime" | "b";

export const pairKey = (subject: string, scenario: string) => `${subject}\u0000${scenario}`;

/** What the orchestrator asks one worker process to measure. */
export interface WorkerPlan {
  sides: Record<Side, string>;
  subjectIds: string[];
  /** Whether to measure by wall clock, or only to pair, check and count the scenarios, for simulation to measure. */
  measure: boolean;
  /** Each earlier process's rounds on this runtime, by pair key, so a pair stops on all of its rounds. */
  priorRounds: Record<string, Round[][]>;
  /** When this process stops measuring, as `Date.now()` milliseconds, counting its loading, checking and allocation sampling. */
  deadline: number;
  /** Whether to sample allocation: once on each runtime is enough, since it doesn't vary between processes. */
  sampleAllocation: boolean;
  sliceNs: number;
  minRounds: number;
  maxRounds: number;
  floor: number;
  earlyStop: boolean;
  seed: number;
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

export interface WorkerResult {
  runtime: RuntimeName;
  version: string;
  machine: Machine;
  seed: number;
  pairs: MeasuredPair[];
  unpaired: Unpaired[];
}

/** A pair measured by simulation, one process per side, with optimisation off, and again with it on when that differed beyond the floor. */
export interface SimulatedPair {
  subject: string;
  scenario: string;
  shortStream: boolean;
  cost: { a: SimulatedCost; b: SimulatedCost };
  optimised?: { a: SimulatedCost; b: SimulatedCost } | { failure: string };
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
