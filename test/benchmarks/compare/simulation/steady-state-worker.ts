/**
 * Simulates one side of one scenario with optimisation on, run under
 * valgrind by `simulate.sh`. After each warm-up length its schedule gives, it
 * measures several windows, each after a minor GC and dumped by its own
 * client request, for the host to read back from the callgrind output once
 * the process has exited. Instrumentation stays on from a reading's first
 * window to its last, since valgrind's memory grows each time it is turned
 * on; what runs between two windows is dumped apart from them.
 *
 * `node steady-state-worker.js <side directory> <subject> <scenario> <load options, as JSON> <schedule, as JSON>`
 */
import { InstrumentHooks } from "@codspeed/core";
import { MEASURED_RUN } from "./runs.ts";
import { scenarioFromArguments } from "./scenario.ts";
import { warmUps, WINDOWS_PER_READING, type Schedule } from "./steady-state.ts";

const BETWEEN_WINDOWS = "bench-compare-between-windows";

const { run, rest } = await scenarioFromArguments();
const schedule = JSON.parse(rest[0]) as Schedule;
const minorGc = () => globalThis.gc?.({ type: "minor" });

let runs = 0;
for (const warmUp of warmUps(schedule)) {
  await run(warmUp - runs);
  minorGc();
  InstrumentHooks.startBenchmark();
  for (let window = 0; window < WINDOWS_PER_READING; window++) {
    if (window > 0) {
      minorGc();
      InstrumentHooks.setExecutedBenchmark(process.pid, BETWEEN_WINDOWS);
    }
    await run(schedule.runsPerWindow);
    InstrumentHooks.setExecutedBenchmark(process.pid, MEASURED_RUN);
  }
  InstrumentHooks.stopBenchmark();
  runs = warmUp + WINDOWS_PER_READING * schedule.runsPerWindow;
}
