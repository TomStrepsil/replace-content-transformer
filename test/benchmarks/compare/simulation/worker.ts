/**
 * One simulated measurement with optimisation off, run under valgrind by
 * `simulate.sh`: loads what one subject needs from one side, warms one of its
 * scenarios up, and runs it between CodSpeed's instrumentation hooks, so that
 * the callgrind output counts that run alone.
 *
 * `node worker.js <side directory> <subject> <scenario> <load options, as JSON>`
 */
import { InstrumentHooks } from "@codspeed/core";
import { MEASURED_RUN, WARM_UP_RUNS } from "./runs.ts";
import { scenarioFromArguments } from "./scenario.ts";

const { run } = await scenarioFromArguments();
await run(WARM_UP_RUNS);
globalThis.gc?.();
InstrumentHooks.startBenchmark();
await run(1);
InstrumentHooks.stopBenchmark();
InstrumentHooks.setExecutedBenchmark(process.pid, MEASURED_RUN);
