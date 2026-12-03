/**
 * One simulated measurement, run under valgrind by `simulate.sh`: loads one
 * side, warms one scenario up, and runs it between CodSpeed's instrumentation
 * hooks, so that the callgrind output counts that run alone.
 *
 * `node worker.js <side directory> <subject> <scenario> <unoptimised | optimised>`
 */
import { InstrumentHooks } from "@codspeed/core";
import { loadSubjects } from "../sides.ts";
import { MEASURED_RUN, RUNS, type Optimisation } from "./runs.ts";

const [directory, subjectId, scenarioName, optimisation] = process.argv.slice(2) as [string, string, string, Optimisation];
const loaded = await loadSubjects(directory);
if (loaded instanceof Error) throw loaded;
const scenario = loaded.subjects.find(({ id }) => id === subjectId)?.scenarios.find(({ name }) => name === scenarioName);
if (!scenario) throw new Error(`${subjectId}, ${scenarioName} isn't on ${directory}`);
if (!InstrumentHooks.isInstrumented()) throw new Error("not running under valgrind, so nothing would be measured");

async function runScenario(times: number): Promise<void> {
  for (let index = 0; index < times; index++) {
    const pending = scenario!.run();
    if (pending instanceof Promise) await pending;
  }
}

const { warmUp, measured } = RUNS[optimisation];
await runScenario(warmUp);
globalThis.gc?.();
InstrumentHooks.startBenchmark();
await runScenario(measured);
InstrumentHooks.stopBenchmark();
InstrumentHooks.setExecutedBenchmark(process.pid, MEASURED_RUN);
