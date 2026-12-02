import { bench, group, run } from "mitata";
import * as harnesses from "../harnesses/index.ts";
import type { BaseHarness } from "../harnesses/types.ts";
import { comparisons } from "./comparisons.ts";
import { summariseComparisons, type BenchResults } from "./summarise-comparisons.ts";
import { scenarios } from "./scenarios.ts";

const allHarnesses: BaseHarness[] = Object.values(harnesses);

function createMockController(outputs: string[]) {
  return {
    enqueue: (chunk: string) => {
      outputs.push(chunk);
    },
    desiredSize: null,
    error: () => {},
    terminate: () => {}
  };
}

// Benchmark setup costs (strategy + transformer creation)
// Uses first scenario as representative example
group("Setup Cost (strategy + transformer creation)", async () => {
  const representativeScenario = scenarios[0]; // "Single chunk, multiple patterns"

  for (const harness of allHarnesses) {
    const {
      name,
      createSearchStrategy,
      createTransformer,
      isAsync
    } = harness;

    const benchReplacement = isAsync
      ? async (match: string) =>
          Promise.resolve(representativeScenario.replacement(match))
      : representativeScenario.replacement;

    bench(name, () => {
      const strategy = createSearchStrategy({
        tokens: representativeScenario.tokens
      });

      createTransformer({ strategy, replacement: benchReplacement });
    });
  }
});

for (const scenario of scenarios) {
  group(scenario.name, async () => {
    for (const harness of allHarnesses) {
      const {
        name,
        createSearchStrategy,
        createTransformer,
        isAsync
      } = harness;

      const benchReplacement = isAsync
        ? async (match: string) => Promise.resolve(scenario.replacement(match))
        : scenario.replacement;

      bench(name, function* () {
        const statelessStrategy = createSearchStrategy({ tokens: scenario.tokens });

        yield {
          async bench() {
            const transformer = createTransformer({
              strategy: statelessStrategy,
              replacement: benchReplacement
            });
            const outputs: string[] = [];
            const controller = createMockController(outputs);
            for (const chunk of scenario.chunks) {
              await transformer.transform(chunk, controller);
            }
            await transformer.flush(controller);
          }
        };
      });
    }
  });
}

const useJson = process.argv.includes("--json");

if (!useJson) {
  console.log("🚀 Algorithm Comparison Benchmark\n");
  console.log(
    `Running ${scenarios.length} scenarios across ${
      allHarnesses.length
    } harnesses...\n`
  );
}

if (useJson) {
  run({
    format: {
      json: {
        debug: false,
        samples: false
      }
    }
  });
} else {
  const results = await run();
  console.log(
    summariseComparisons(
      comparisons,
      results as unknown as BenchResults,
      scenarios.map(({ name }) => name)
    )
  );
}
