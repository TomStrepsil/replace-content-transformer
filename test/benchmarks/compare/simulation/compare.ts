import path from "node:path";
import { SIDE_NAMES, type SimulatedPair, type SimulationResult, type WorkerPlan } from "../protocol.ts";
import type { Sides } from "../sides.ts";
import { simulatedVerdict } from "../statistics.ts";
import { logRatio } from "./callgrind.ts";
import { startSimulator, type SimulationTask } from "./simulator.ts";
import { scheduleFor, steadyState } from "./steady-state.ts";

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
 * that differ beyond the floor again with it on, after warm-ups long enough
 * for V8 to have optimised them.
 * The base loads only the own copies its subject does, so that both sides of
 * every other pair get the same arguments.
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
    const taskFor = (side: "a" | "b", { subject, scenario }: { subject: string; scenario: string }): SimulationTask => {
      const only = checked.loads[subject];
      const copies = side === "a" ? ownCopies.filter((module) => only.modules?.includes(module)) : [];
      return { side: sides[side], subject, scenario, load: { only, ...(copies.length > 0 && { ownCopies: copies }) } };
    };

    console.error(`Simulating ${checked.pairs.length} pair(s) on Node with optimisation off, a process per side and scenario, ${jobs} at a time…`);
    const costs = await simulator.measure(checked.pairs.flatMap((pair) => [taskFor("a", pair), taskFor("b", pair)]));
    const pairs: SimulatedPair[] = [];
    const unpaired = [...checked.unpaired];
    checked.pairs.forEach(({ subject, scenario, shortStream, counts, heap }, index) => {
      const [a, b] = [costs[2 * index], costs[2 * index + 1]];
      const failed = (side: "a" | "b", error: Error) =>
        unpaired.push({ subject, scenario, reason: "invalid", detail: `simulating ${SIDE_NAMES[side]} failed: ${error.message}` });
      if (a instanceof Error) failed("a", a);
      else if (b instanceof Error) failed("b", b);
      else pairs.push({ subject, scenario, shortStream, cost: { a, b }, counts, ...(heap && { heap }) });
    });

    const changed = pairs.filter(({ cost }) => simulatedVerdict(logRatio(cost), floor) !== "within noise");
    if (changed.length > 0) {
      console.error(`Simulating the ${changed.length} pair(s) that changed beyond the floor again, with optimisation on, after warm-ups long enough for V8 to optimise them…`);
      let done = 0;
      await Promise.all(
        changed.map(async (pair) => {
          const schedule = scheduleFor(pair.cost.a.cycles);
          const [a, b] = await Promise.all((["a", "b"] as const).map((side) => simulator.measureSteadyState({ ...taskFor(side, pair), schedule })));
          if (a instanceof Error) pair.optimised = { failure: `on ${SIDE_NAMES.a}: ${a.message}` };
          else if (b instanceof Error) pair.optimised = { failure: `on ${SIDE_NAMES.b}: ${b.message}` };
          else pair.optimised = steadyState(a, b);
          console.error(`  ${++done} of ${changed.length} pair(s) simulated with optimisation on`);
        })
      );
    }
    return { version: simulator.version, valgrind: simulator.valgrind, machine: checked.machine, floor, optimisedFloor, pairs, unpaired };
  } finally {
    simulator.stop();
  }
}
