import { InstrumentHooks } from "@codspeed/core";
import { loadSubjects } from "../sides.ts";
import type { LoadOptions } from "../subjects/types.ts";

/**
 * The scenario a simulation worker's first four arguments name, `<side
 * directory> <subject> <scenario> <load options, as JSON>`, loaded from that
 * side, as a function that runs it a number of times, with the worker's other
 * arguments. Throws unless the process runs under valgrind, since nothing
 * would be measured.
 */
export async function scenarioFromArguments(): Promise<{ run: (times: number) => Promise<void>; rest: string[] }> {
  const [directory, subjectId, scenarioName, options, ...rest] = process.argv.slice(2);
  const loaded = await loadSubjects(directory, JSON.parse(options) as LoadOptions);
  if (loaded instanceof Error) throw loaded;
  const scenario = loaded.subjects.find(({ id }) => id === subjectId)?.scenarios.find(({ name }) => name === scenarioName);
  if (!scenario) throw new Error(`${subjectId}, ${scenarioName} isn't on ${directory}`);
  if (!InstrumentHooks.isInstrumented()) throw new Error("not running under valgrind, so nothing would be measured");
  return {
    async run(times) {
      for (let index = 0; index < times; index++) {
        const pending = scenario.run();
        if (pending instanceof Promise) await pending;
      }
    },
    rest
  };
}
