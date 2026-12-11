/**
 * Runs of a scenario simulated with optimisation off before the one run
 * measured. It matches CodSpeed's own warm-up: enough to fill inline caches.
 */
export const WARM_UP_RUNS = 7;

/** The name a worker gives its measured region, which labels it in the callgrind output. */
export const MEASURED_RUN = "bench-compare-measured-run";
