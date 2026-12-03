export type Optimisation = "unoptimised" | "optimised";

/**
 * Runs of a scenario before and inside the measured region. Unoptimised, the
 * warm-up matches CodSpeed's own: enough to fill inline caches before the one
 * run counted. Optimised, it is long enough for V8 to tier the hot functions
 * up, and the cost is the mean of several runs.
 */
export const RUNS: Record<Optimisation, { warmUp: number; measured: number }> = {
  unoptimised: { warmUp: 7, measured: 1 },
  optimised: { warmUp: 20, measured: 10 }
};

/** The name the worker gives its measured region, which labels it in the callgrind output. */
export const MEASURED_RUN = "bench-compare-measured-run";
