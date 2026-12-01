import { describe, expect } from "vitest";
import { fc } from "@fast-check/vitest";
import PartialMatchRegExp from "regex-partial-match";
import { LeanRegexSearchStrategy, RegexSearchStrategy } from "../index.ts";
import {
  canonicalResultsOf,
  collectPausedSearchStrategyResults,
  collectSearchStrategyResults,
  collectStoppedSearchStrategyResults,
  regexMatchDetailsOf
} from "../../../test/search-strategy-results.ts";
import { chunksOver, regexPattern } from "../../../test/fuzz/arbitraries.ts";
import { fuzz } from "../../../test/fuzz/fuzz.ts";
import { nativeMatchDetails, nativeSegments } from "../../../test/fuzz/references.ts";

const units = ["a", "b", "c", "\n", "😀"];

const strategies = {
  RegexSearchStrategy: (pattern: RegExp) => new RegexSearchStrategy(pattern),
  LeanRegexSearchStrategy: (pattern: RegExp) => new LeanRegexSearchStrategy(new PartialMatchRegExp(pattern))
};

describe.each(Object.keys(strategies) as (keyof typeof strategies)[])(
  "%s, over generated patterns, haystacks and splits",
  (name) => {
    const strategyFor = strategies[name];

    fuzz(
      `${name}/matches-native`,
      "reports the matches, captures and indices a non-streaming global exec would, and reproduces the input, however it is split",
      [regexPattern(), chunksOver(units)],
      (pattern: RegExp, chunks: string[]) => {
        const haystack = chunks.join("");
        const strategy = strategyFor(pattern);
        const collected = collectSearchStrategyResults(strategy, chunks);

        expect({ ...canonicalResultsOf(strategy, collected), details: regexMatchDetailsOf(collected) }).toEqual({
          segments: nativeSegments(pattern, haystack),
          output: haystack,
          details: nativeMatchDetails(pattern, haystack)
        });
      }
    );

    fuzz(
      `${name}/paused`,
      "reports the same results when paused at every match as when uninterrupted",
      [regexPattern(), chunksOver(units)],
      (pattern: RegExp, chunks: string[]) => {
        const strategy = strategyFor(pattern);
        const { results, settledResults } = collectSearchStrategyResults(strategy, chunks);

        expect(collectPausedSearchStrategyResults(strategy, chunks)).toEqual([...results, ...settledResults]);
      }
    );

    fuzz(
      `${name}/stopped`,
      "reproduces the input when stopped at any match",
      [regexPattern(), chunksOver(units), fc.integer({ min: 1, max: 4 })],
      (pattern: RegExp, chunks: string[], limit: number) => {
        const { output } = collectStoppedSearchStrategyResults(strategyFor(pattern), chunks, limit);

        expect(output).toBe(chunks.join(""));
      }
    );
  }
);
