import path from "node:path";
import type { SimulatedPair, SimulationResult, WorkerPlan } from "../protocol.ts";
import type { Sides } from "../sides.ts";
import { simulatedVerdict } from "../statistics.ts";
import { logRatio } from "./callgrind.ts";
import { startSimulator, type SimulationTask } from "./simulator.ts";

export interface SimulationOptions {
  repoRoot: string;
  /** Where plans and callgrind output go while running: under the checkout, so the container can reach it. */
  scratch: string;
  jobs: number;
  sides: Sides;
  /** Harness modules that don't load against the base, which A and A′ load from the base's own tooling instead. */
  ownCopies: string[];
  subjectIds: string[];
  /** The smallest difference treated as a change, as a log ratio, with optimisation off and on. */
  floor: number;
  optimisedFloor: number;
}

/**
 * Checks and counts each scenario natively in the image, then simulates each
 * side of each pair in its own process with optimisation off, and the pairs
 * that differ beyond the floor again with it on.
 */
export async function simulateComparison(options: SimulationOptions): Promise<SimulationResult> {
  const { sides, ownCopies, jobs, floor, optimisedFloor } = options;
  const simulator = startSimulator(options);
  try {
    const plan: WorkerPlan = {
      sides,
      ownCopies,
      subjectIds: options.subjectIds,
      sampleAllocation: true,
      output: path.join(options.scratch, "check.result.json")
    };
    console.error("Checking each scenario on Node in the simulation image…");
    const checked = simulator.check(plan);
    const tasksFor = (pairs: { subject: string; scenario: string }[]): SimulationTask[] =>
      pairs.flatMap(({ subject, scenario }) => [
        { side: sides.a, subject, scenario, load: { only: checked.loads[subject], ownCopies } },
        { side: sides.b, subject, scenario, load: { only: checked.loads[subject] } }
      ]);
    const sidesOf = <T>(costs: T[], index: number) => [costs[2 * index], costs[2 * index + 1]];

    console.error(`Simulating ${checked.pairs.length} pair(s) on Node with optimisation off, a process per side and scenario, ${jobs} at a time…`);
    const costs = await simulator.measure(tasksFor(checked.pairs), "unoptimised");
    const pairs: SimulatedPair[] = [];
    const unpaired = [...checked.unpaired];
    checked.pairs.forEach(({ subject, scenario, shortStream, counts, heap }, index) => {
      const [a, b] = sidesOf(costs, index);
      const failed = (side: string, error: Error) =>
        unpaired.push({ subject, scenario, reason: "invalid", detail: `simulating ${side} failed: ${error.message}` });
      if (a instanceof Error) failed("the base", a);
      else if (b instanceof Error) failed("the head", b);
      else pairs.push({ subject, scenario, shortStream, cost: { a, b }, counts, ...(heap && { heap }) });
    });

    const changed = pairs.filter(({ cost }) => simulatedVerdict(logRatio(cost), floor) !== "within noise");
    if (changed.length > 0) {
      console.error(`Simulating the ${changed.length} pair(s) that changed beyond the floor again, with optimisation on…`);
      const optimised = await simulator.measure(tasksFor(changed), "optimised");
      changed.forEach((pair, index) => {
        const [a, b] = sidesOf(optimised, index);
        if (a instanceof Error) pair.optimised = { failure: `on the base: ${a.message}` };
        else if (b instanceof Error) pair.optimised = { failure: `on the head: ${b.message}` };
        else pair.optimised = { a, b };
      });
    }
    return { version: simulator.version, valgrind: simulator.valgrind, machine: checked.machine, floor, optimisedFloor, pairs, unpaired };
  } finally {
    simulator.stop();
  }
}
