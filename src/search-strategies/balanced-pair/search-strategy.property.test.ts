import { describe, expect } from "vitest";
import { fc } from "@fast-check/vitest";
import { BalancedPairSearchStrategy } from "../index.ts";
import {
  canonicalResultsOf,
  collectPausedSearchStrategyResults,
  collectSearchStrategyResults,
  collectStoppedSearchStrategyResults,
  streamIndicesOf,
  type CanonicalSegment
} from "../../../test/search-strategy-results.ts";
import { chunksOver, textOver } from "../../../test/fuzz/arbitraries.ts";
import { fuzz } from "../../../test/fuzz/fuzz.ts";
import { streamIndicesIn } from "../../../test/fuzz/references.ts";

const units = ["(", ")", "a", "*", "😀"];
const anchor = textOver(units, { minLength: 1, maxLength: 2 });
const anchors = fc.tuple(anchor, anchor).filter(([opening, closing]) => opening !== closing);

function overlaps(first: string, second: string): boolean {
  for (let length = 1; length < Math.min(first.length, second.length) + 1; length++) {
    if (first.endsWith(second.slice(0, length))) return true;
  }
  return first.includes(second);
}

const anchorsThatCannotOverlap = anchors.filter(
  ([opening, closing]) => !overlaps(opening, closing) && !overlaps(closing, opening)
);

function nestedPairSegments(opening: string, closing: string, haystack: string): CanonicalSegment[] {
  const segments: CanonicalSegment[] = [];
  let text = "";
  let at = 0;
  while (at < haystack.length) {
    if (!haystack.startsWith(opening, at)) {
      text += haystack[at++];
      continue;
    }
    let depth = 0;
    let end = at;
    while (end < haystack.length) {
      if (haystack.startsWith(opening, end)) {
        depth++;
        end += opening.length;
      } else if (haystack.startsWith(closing, end)) {
        depth--;
        end += closing.length;
        if (depth === 0) break;
      } else end++;
    }
    if (depth > 0) {
      text += haystack.slice(at);
      break;
    }
    if (text) segments.push({ isMatch: false, text });
    text = "";
    segments.push({ isMatch: true, text: haystack.slice(at, end) });
    at = end;
  }
  if (text) segments.push({ isMatch: false, text });
  return segments;
}

function indexedResultsOf(opening: string, closing: string, chunks: string[]) {
  const strategy = new BalancedPairSearchStrategy(opening, closing);
  const collected = collectSearchStrategyResults(strategy, chunks);
  return { ...canonicalResultsOf(strategy, collected), streamIndices: streamIndicesOf(collected) };
}

describe("BalancedPairSearchStrategy, over generated haystacks and splits", () => {
  fuzz(
    "balanced-pair/matches-nesting-scan",
    "reports the pairs and indices a non-streaming nesting scan would, and reproduces the input, however it is split, for anchors that cannot overlap",
    [anchorsThatCannotOverlap, chunksOver(units)],
    ([opening, closing]: [string, string], chunks: string[]) => {
      const haystack = chunks.join("");
      const segments = nestedPairSegments(opening, closing, haystack);

      expect(indexedResultsOf(opening, closing, chunks)).toEqual({
        segments,
        output: haystack,
        streamIndices: streamIndicesIn(segments)
      });
    }
  );

  fuzz(
    "balanced-pair/split-invariant",
    "reports the same results and indices however the input is split as for the unsplit input, for any anchors",
    [anchors, chunksOver(units)],
    ([opening, closing]: [string, string], chunks: string[]) => {
      expect(indexedResultsOf(opening, closing, chunks)).toEqual(indexedResultsOf(opening, closing, [chunks.join("")]));
    }
  );

  fuzz(
    "balanced-pair/paused",
    "reports the same results when paused at every match as when uninterrupted",
    [anchors, chunksOver(units)],
    ([opening, closing]: [string, string], chunks: string[]) => {
      const strategy = new BalancedPairSearchStrategy(opening, closing);
      const { results, settledResults } = collectSearchStrategyResults(strategy, chunks);

      expect(collectPausedSearchStrategyResults(strategy, chunks)).toEqual([...results, ...settledResults]);
    }
  );

  fuzz(
    "balanced-pair/stopped",
    "reproduces the input when stopped at any match",
    [anchors, chunksOver(units), fc.integer({ min: 1, max: 4 })],
    ([opening, closing]: [string, string], chunks: string[], limit: number) => {
      const { output } = collectStoppedSearchStrategyResults(new BalancedPairSearchStrategy(opening, closing), chunks, limit);

      expect(output).toBe(chunks.join(""));
    }
  );
});
