import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createSourceGraph } from "../select.ts";

const HARNESS_DIRECTORY = "test/benchmarks/";
const MEASUREMENT_ENTRIES = [
  "test/benchmarks/compare/subjects/api.ts",
  "test/benchmarks/compare/worker.ts",
  "test/benchmarks/compare/simulation/worker.ts",
  "test/benchmarks/compare/simulation/simulator.ts",
  "test/benchmarks/compare/history/simulate-commit.ts"
];

/** The benchmark files that shape a point's costs: the API drivers, the workers that run them and the simulation around them, without the package they measure. */
export function harnessFiles(repoRoot: string): string[] {
  const closure = createSourceGraph(repoRoot).closureOf(MEASUREMENT_ENTRIES.map((module) => ({ module })));
  return [...closure].filter((file) => file.startsWith(HARNESS_DIRECTORY)).sort();
}

/** A hash of `harnessFiles`, so points measured with a different workload aren't charted alongside each other. */
export function harnessHash(repoRoot: string): string {
  const hash = createHash("sha256");
  for (const file of harnessFiles(repoRoot)) hash.update(file).update("\0").update(readFileSync(path.join(repoRoot, file))).update("\0");
  return hash.digest("hex");
}
