/**
 * One simulated measurement, run under valgrind by `simulate.sh`: loads what
 * one subject needs from one side, warms one of its scenarios up, and runs it
 * between CodSpeed's instrumentation hooks, so that the callgrind output
 * counts that run alone.
 *
 * `node worker.js <side directory> <subject> <scenario> <load options, as JSON> <unoptimised | optimised>`
 */
import { InstrumentHooks } from "@codspeed/core";
import { loadSubjects } from "../sides.ts";
import type { LoadOptions } from "../subjects/types.ts";
import { MEASURED_RUN, RUNS, type Optimisation } from "./runs.ts";

const [directory, subjectId, scenarioName, options, optimisation] = process.argv.slice(2) as [string, string, string, string, Optimisation];
const loaded = await loadSubjects(directory, JSON.parse(options) as LoadOptions);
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
