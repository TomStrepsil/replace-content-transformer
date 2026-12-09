import path from "node:path";
import type { Unpaired } from "../protocol.ts";
import { buildSides } from "../sides.ts";
import { startSimulator } from "../simulation/simulator.ts";
import type { Image, PointResult } from "./point.ts";
import type { Machine } from "../runtime.ts";

export interface CommitCosts {
  image: Image;
  machine: Machine;
  results: PointResult[];
  gaps: Unpaired[];
}

/**
 * Simulates each of `subjectIds` on one commit alone, with optimisation off,
 * after checking its output natively in the image as `bench:compare` does. The
 * commit is built twice, as the check pairs two sides, and only one is simulated.
 */
export async function simulateCommit({
  repoRoot,
  sha,
  subjectIds,
  jobs
}: {
  repoRoot: string;
  sha: string;
  subjectIds: string[];
  jobs: number;
}): Promise<CommitCosts> {
  const buildRoot = path.join(repoRoot, "test/benchmarks/build");
  const scratch = path.join(buildRoot, "history-scratch");
  const sides = buildSides({ repoRoot, base: sha, head: sha, outDir: path.join(buildRoot, "history-sides"), ownDependencies: true });
  try {
    const simulator = startSimulator({ repoRoot, scratch, jobs });
    try {
      const checked = simulator.check({ sides, ownCopies: [], subjectIds, sampleAllocation: false, output: path.join(scratch, "check.result.json") });
      const costs = await simulator.measure(
        checked.pairs.map(({ subject, scenario }) => ({ side: sides.a, subject, scenario, load: { only: checked.loads[subject] } })),
        "unoptimised"
      );
      const results: PointResult[] = [];
      const failures: string[] = [];
      checked.pairs.forEach(({ subject, scenario, shortStream }, index) => {
        const cost = costs[index];
        if (cost instanceof Error) failures.push(`${subject}, ${scenario}: ${cost.message}`);
        else results.push({ subject, scenario, shortStream, cycles: cost.cycles, instructions: cost.instructions });
      });
      if (failures.length > 0) throw new Error(`simulating ${failures.length} scenario(s) failed:\n${failures.join("\n")}`);
      const image = { node: simulator.version, valgrind: simulator.valgrind, context: simulator.context, arch: checked.machine.arch };
      return { image, machine: checked.machine, results, gaps: checked.unpaired };
    } finally {
      simulator.stop();
    }
  } finally {
    sides.remove();
  }
}
