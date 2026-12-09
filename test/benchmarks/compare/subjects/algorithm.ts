/**
 * The algorithm suite's harnesses, over its scenarios: shipped strategies and
 * engines, and the references they are compared with, without an adapter.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { BaseHarness } from "../../harnesses/types.ts";
import { scenarios as algorithmScenarios, type BenchmarkScenario } from "../../algorithm/scenarios.ts";
import { HeldCounter } from "./held-counter.ts";
import { HARNESSES, HARNESSES_IN_TOOLING, SHORT_STREAM_LENGTH, type LoadedSubjects, type Scenario } from "./types.ts";

const MODULE_EXTENSION = import.meta.url.slice(import.meta.url.lastIndexOf("."));
const RE_EXPORTED_MODULE = /from "\.\/([^"]+)\.(?:ts|js)"/g;

const controllerInto = (enqueue: (chunk: string) => void) => ({
  enqueue,
  desiredSize: null,
  error: () => {},
  terminate: () => {}
});

async function drive(
  harness: BaseHarness,
  strategy: unknown,
  replacement: (match: string) => string,
  chunks: string[],
  enqueue: (chunk: string) => void,
  afterChunk: (chunk: string) => void = () => {}
): Promise<void> {
  const transformer = harness.createTransformer({
    strategy,
    replacement: harness.isAsync ? async (match) => replacement(match) : replacement
  });
  const controller = controllerInto(enqueue);
  for (const chunk of chunks) {
    await transformer.transform(chunk, controller);
    afterChunk(chunk);
  }
  await transformer.flush(controller);
}

function scenarioOf(harness: BaseHarness, scenario: BenchmarkScenario): Scenario {
  const strategy = harness.createSearchStrategy({ tokens: scenario.tokens });
  const discard = () => {};
  return {
    name: scenario.name,
    shortStream: scenario.chunks.join("").length < SHORT_STREAM_LENGTH,
    run: () => drive(harness, strategy, scenario.replacement, scenario.chunks, discard),
    async check() {
      const counter = new HeldCounter();
      let matches = 0;
      const replacement = (match: string) => {
        const replaced = scenario.replacement(match);
        counter.replaced(match.length, replaced.length);
        matches++;
        return replaced;
      };
      await drive(harness, strategy, replacement, scenario.chunks, (chunk) => counter.emitted(chunk), (chunk) => {
        counter.wrote(chunk.length);
        counter.settled();
      });
      if (matches !== scenario.expectedMatches) {
        throw new Error(`${harness.name}, ${scenario.name}: ${matches} matches, where the scenario expects ${scenario.expectedMatches}`);
      }
      if (scenario.validate && !scenario.validate(counter.output())) {
        throw new Error(`${harness.name}, ${scenario.name}: the output isn't what the scenario expects`);
      }
      return counter.counts();
    }
  };
}

/**
 * Each harness module the harness index re-exports, or only those in
 * `modules`, loaded on its own, so one that doesn't load against the side
 * measured leaves out only its own subjects. Those in `ownCopies` are loaded
 * from `ownTooling`, a build of the side with its own harnesses, instead, and
 * one the side has no copy of leaves no subjects and no failure, as a module
 * new to the head.
 */
export async function algorithmSubjects({
  modules,
  ownTooling,
  ownCopies = []
}: { modules?: string[]; ownTooling?: string; ownCopies?: string[] } = {}): Promise<LoadedSubjects> {
  const index = readFileSync(new URL(`../../harnesses/index${MODULE_EXTENSION}`, import.meta.url), "utf8");
  const loaded: LoadedSubjects = { subjects: [], failures: [] };
  for (const [, name] of index.matchAll(RE_EXPORTED_MODULE)) {
    const module = `${HARNESSES}${name}.ts`;
    if (modules && !modules.includes(module)) continue;
    const ownCopy =
      ownTooling !== undefined && ownCopies.includes(module) ? path.join(ownTooling, HARNESSES_IN_TOOLING, `${name}${MODULE_EXTENSION}`) : undefined;
    if (ownCopy !== undefined && !existsSync(ownCopy)) continue;
    const url = ownCopy ? pathToFileURL(ownCopy).href : new URL(`../../harnesses/${name}${MODULE_EXTENSION}`, import.meta.url).href;
    try {
      const exports: Record<string, BaseHarness> = await import(url);
      for (const harness of Object.values(exports)) {
        loaded.subjects.push({
          id: `algorithm/${harness.name}`,
          suite: "algorithm",
          labels: [harness.name],
          uses: [{ module }],
          scenarios: algorithmScenarios.map((scenario) => scenarioOf(harness, scenario))
        });
      }
    } catch (error) {
      loaded.failures.push({ module, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return loaded;
}
