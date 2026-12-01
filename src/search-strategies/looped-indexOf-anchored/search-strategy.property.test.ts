import { describe, expect } from "vitest";
import { fc } from "@fast-check/vitest";
import { StringAnchorSearchStrategy } from "../index.ts";
import {
  canonicalResultsOf,
  collectPausedSearchStrategyResults,
  collectSearchStrategyResults,
  collectStoppedSearchStrategyResults,
  streamIndicesOf
} from "../../../test/search-strategy-results.ts";
import { anchorsOver, chunksOver } from "../../../test/fuzz/arbitraries.ts";
import { fuzz } from "../../../test/fuzz/fuzz.ts";
import { lazyAnchorPattern, nativeSegments, streamIndicesIn } from "../../../test/fuzz/references.ts";

const units = ["a", "b", "😀"];

describe("StringAnchorSearchStrategy, over generated haystacks and splits", () => {
  fuzz(
    "string-anchor/matches-reference",
    "reports the matches and indices a non-streaming lazy match of the anchors would, and reproduces the input, however it is split",
    [anchorsOver(units), chunksOver(units)],
    (anchors: string[], chunks: string[]) => {
      const haystack = chunks.join("");
      const strategy = new StringAnchorSearchStrategy(anchors);
      const collected = collectSearchStrategyResults(strategy, chunks);
      const segments = nativeSegments(lazyAnchorPattern(anchors), haystack);

      expect({ ...canonicalResultsOf(strategy, collected), streamIndices: streamIndicesOf(collected) }).toEqual({
        segments,
        output: haystack,
        streamIndices: streamIndicesIn(segments)
      });
    }
  );

  fuzz(
    "string-anchor/paused",
    "reports the same results when paused at every match as when uninterrupted",
    [anchorsOver(units), chunksOver(units)],
    (anchors: string[], chunks: string[]) => {
      const strategy = new StringAnchorSearchStrategy(anchors);
      const { results, settledResults } = collectSearchStrategyResults(strategy, chunks);

      expect(collectPausedSearchStrategyResults(strategy, chunks)).toEqual([...results, ...settledResults]);
    }
  );

  fuzz(
    "string-anchor/stopped",
    "reproduces the input when stopped at any match",
    [anchorsOver(units), chunksOver(units), fc.integer({ min: 1, max: 4 })],
    (anchors: string[], chunks: string[], limit: number) => {
      const { output } = collectStoppedSearchStrategyResults(new StringAnchorSearchStrategy(anchors), chunks, limit);

      expect(output).toBe(chunks.join(""));
    }
  );
});
