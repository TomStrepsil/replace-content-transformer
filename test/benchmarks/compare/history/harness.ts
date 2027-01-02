import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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
const MEASUREMENT_PACKAGES = ["@codspeed/core", "typescript"];

/** The benchmark files that shape a point's costs: the API drivers, the workers that run them and the simulation around them, without the package they measure. */
export async function harnessFiles(repoRoot: string): Promise<string[]> {
  await using graph = await createSourceGraph(repoRoot);
  const closure = await graph.closureOf(MEASUREMENT_ENTRIES.map((module) => ({ module })));
  return [...closure].filter((file) => file.startsWith(HARNESS_DIRECTORY)).sort();
}

/** The installed version of each package outside the harness that shapes a point: the instrumentation in the measured process, and the compiler that builds each commit. */
export function measurementPackages(): Record<string, string> {
  const require = createRequire(import.meta.url);
  return Object.fromEntries(MEASUREMENT_PACKAGES.map((name) => [name, require(`${name}/package.json`).version as string]));
}

/** A hash of `harnessFiles` and `measurementPackages`, so points measured with a different workload aren't charted alongside each other. */
export async function harnessHash(repoRoot: string): Promise<string> {
  const hash = createHash("sha256");
  for (const file of await harnessFiles(repoRoot)) hash.update(file).update("\0").update(readFileSync(path.join(repoRoot, file))).update("\0");
  for (const [name, version] of Object.entries(measurementPackages())) hash.update(`${name}@${version}\0`);
  return hash.digest("hex");
}
