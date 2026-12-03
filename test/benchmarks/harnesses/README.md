# Harnesses

Each harness wraps one implementation, shipped or a [reference](../references/README.md), in a common `BaseHarness` shape ([`types.ts`](./types.ts)), so they can all run through the same scenarios:

- `name`, `isAsync`
- `createSearchStrategy({ tokens })` builds the strategy (kept separate so benchmarks can measure setup cost on its own)
- `createTransformer({ strategy, replacement })` returns a `{ transform, flush }` pair
- `skipScenario?(meta)` returns `true` for scenarios the algorithm can't support

[`engine-harness.ts`](./engine-harness.ts) adapts the different engine shapes (the serial engine with a sync or async replacement, callback, generator, legacy transformer) to that `{ transform, flush }` pair.

Every harness exported from [`index.ts`](./index.ts) runs through the scenarios in [`validate-functionality.test.ts`](../algorithm/validate-functionality.test.ts) as part of `npm test` (single and multi-chunk replacements, tokens split at chunk boundaries, consecutive and nested patterns, false starts, pathological and edge cases, and real-world templating), and is then benchmarked by [`comparison.bench.ts`](../algorithm/comparison.bench.ts) over the scenarios in [`scenarios.ts`](../algorithm/scenarios.ts), which `npm run bench:compare` also uses. Each harness also belongs to at least one comparison in [`comparisons.ts`](../algorithm/comparisons.ts), which `comparisons.test.ts` checks.

## Adding a harness

1. Add a harness file here using the matching `engine-harness.ts` adapter.
2. Export it from `index.ts`.
3. Add it to a comparison in [`comparisons.ts`](../algorithm/comparisons.ts), against the baseline it is measured against, and to the table in the [references README](../references/README.md#️-comparisons).
4. Run `npm test` and make sure every validation scenario passes or is skipped deliberately.

## Skipping unsupported scenarios

When a scenario falls outside what an algorithm is designed to handle (e.g. unbalanced delimiters for `BalancedPairSearchStrategy`, or empty chunks for the canonical WHATWG example), don't add special-case code to the strategy to make it pass. Tag the scenario with metadata (`balanced: false`, `noEmptyChunks: true`) and have the harness's `skipScenario` return `true` for it, so the suite skips it via `test.skipIf`. Note why on the harness.
