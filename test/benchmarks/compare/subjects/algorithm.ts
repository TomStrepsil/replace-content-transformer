/**
 * The algorithm suite's harnesses, over its scenarios: shipped strategies and
 * engines, and the references they are compared with, without an adapter.
 */
import { readFileSync } from "node:fs";
import type { BaseHarness } from "../../harnesses/types.ts";
import { scenarios as algorithmScenarios, type BenchmarkScenario } from "../../algorithm/scenarios.ts";
import { HeldCounter } from "./held-counter.ts";
import type { LoadedSubjects, Scenario } from "./types.ts";

const HARNESSES = "test/benchmarks/harnesses";
const SHORT_STREAM_LENGTH = 1024;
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
 * Each harness module the harness index re-exports, loaded on its own, so one
 * that doesn't load against the side measured leaves out only its own subjects.
 */
export async function algorithmSubjects(): Promise<LoadedSubjects> {
  const index = readFileSync(new URL(`../../harnesses/index${MODULE_EXTENSION}`, import.meta.url), "utf8");
  const loaded: LoadedSubjects = { subjects: [], failures: [] };
  for (const [, name] of index.matchAll(RE_EXPORTED_MODULE)) {
    const module = `${HARNESSES}/${name}.ts`;
    try {
      const exports = await import(new URL(`../../harnesses/${name}${MODULE_EXTENSION}`, import.meta.url).href);
      for (const harness of Object.values(exports as Record<string, BaseHarness>)) {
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
