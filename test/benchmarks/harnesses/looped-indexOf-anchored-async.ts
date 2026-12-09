import { SerialTransformEngine } from "../../../src/engines/serial-transform-engine.ts";
import { asyncHarnessTransformer } from "./engine-harness.ts";
import { StringAnchorSearchStrategy } from "../../../src/search-strategies/string-anchor/search-strategy.ts";
import type { ReplacementContext } from "../../../src/engines/types.ts";

export const LoopedIndexOfAnchoredAsyncHarness = {
  name: "Looped IndexOf Anchored (Async)",
  isAsync: true,
  createSearchStrategy: ({
    tokens
  }: {
    tokens: string[];
    replacement?: (match: string, context: ReplacementContext) => string;
  }) => {
    return new StringAnchorSearchStrategy(tokens);
  },
  createTransformer: ({
    strategy,
    replacement
  }: {
    strategy: StringAnchorSearchStrategy;
    replacement: (match: string, context: ReplacementContext) => Promise<string>;
  }) =>
    asyncHarnessTransformer(
      new SerialTransformEngine({
        searchStrategy: strategy,
        replacement
      })
    )
};
