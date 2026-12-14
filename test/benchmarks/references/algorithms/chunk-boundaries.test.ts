import { describe, expect, it } from "vitest";
import {
  BufferedIndexOfCancellableSearchStrategy,
  IndexOfKnuthMorrisPrattSearchStrategy,
  LoopedIndexOfCancellableSearchStrategy
} from "./index.ts";
import { collectSearchStrategyResults } from "../../../utilities.ts";
import { everySplitOf } from "../../../splits.ts";

describe.each([
  ["LoopedIndexOfCancellable", LoopedIndexOfCancellableSearchStrategy],
  ["IndexOfKnuthMorrisPratt", IndexOfKnuthMorrisPrattSearchStrategy],
  ["BufferedIndexOfCancellable", BufferedIndexOfCancellableSearchStrategy]
])("%s", (_name, Strategy) => {
  it.each([
    ["a partial match that fails, then the rest of the needle", "abxc", []],
    ["a partial match that fails, then a whole match", "abxcabc", [[4, 7]]],
    ["a partial match that fails where another starts", "ababc", [[2, 5]]]
  ])("finds the same matches however the input is split, with %s", (_label, input, expected) => {
    for (const chunks of everySplitOf(input)) {
      const { results, settledResults } = collectSearchStrategyResults(new Strategy("abc"), chunks);
      const matches = [...results, ...settledResults].flatMap((result) => (result.isMatch ? [result.streamIndices] : []));
      expect(matches, chunks.join("|")).toEqual(expected);
    }
  });
});
