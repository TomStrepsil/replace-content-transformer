import type { Use } from "../select.ts";

/** Counts of the work one run does. They don't vary between runs, so a change in one explains a change in time. */
export interface WorkCounts {
  outputChunks: number;
  /** The most input held back at once after a chunk is written: code units for text, bytes for bytes. */
  peakHeld: number;
}

/** Where the harness modules are within a side's tooling, `test/` or its own `own-test/`. */
export const HARNESSES_IN_TOOLING = "benchmarks/harnesses";
/** The harness modules' directory, which their module ids start with. */
export const HARNESSES = `test/${HARNESSES_IN_TOOLING}/`;

/** The length, in code units or bytes, below which a scenario's stream is short. */
export const SHORT_STREAM_LENGTH = 1024;

export interface Scenario {
  name: string;
  /** A stream under `SHORT_STREAM_LENGTH`, whose cost is mostly construction, and noisier to measure. */
  shortStream: boolean;
  run(): unknown;
  /** Untimed: throws if the output is wrong, checking `run`'s own path too where counting the work takes another, and otherwise counts the work. */
  check(): Promise<WorkCounts>;
}

export interface Subject {
  /** Stable across both sides, so the base and the head are paired by it. */
  id: string;
  suite: "api" | "algorithm" | "regex-shapes";
  /** What the subject measures, as parts that group it in the report, such as strategy, adapter and engine. */
  labels: string[];
  /** What the subject runs, so it is selected when any of it changes. */
  uses: Use[];
  scenarios: Scenario[];
}

/** A module of subjects that didn't load against the side measured, so its subjects are missing there. */
export interface LoadFailure {
  module: string;
  message: string;
  /** Set when the module is a whole suite, so that every subject of the suite is missing. */
  suite?: Subject["suite"];
}

export interface LoadedSubjects {
  subjects: Subject[];
  failures: LoadFailure[];
}

/** The subjects one process needs: a suite, and within the algorithm suite the harness modules its subjects come from. */
export interface SubjectLoad {
  suite: Subject["suite"];
  modules?: string[];
}

export interface LoadOptions {
  /** Absent, every suite and every harness module is loaded. */
  only?: SubjectLoad;
  /** The side's own `test/`, built: `loadSubjects` gives it, as `own-test/` in the side. */
  ownTooling?: string;
  /** Harness modules to load from `ownTooling` instead of this checkout's. One it doesn't have leaves its subjects missing, as new to the head. */
  ownCopies?: string[];
}
