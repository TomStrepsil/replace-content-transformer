import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "../../src/search-strategies/regex/search-strategy.js";
import type { StreamRegexMatch } from "../../src/search-strategies/regex/types.js";
import { withModules } from "regex-partial-match/core";
import { backreferencesWith } from "regex-partial-match/modules/backreferences";
import {
  collectCanonicalSearchStrategyResults,
  collectSearchStrategyResults,
  processChunkResults,
  regexMatchDetailsOf
} from "../utilities.js";
import type { CanonicalSegment, MatchResult } from "../utilities.js";
import {
  everySplitOf,
  everyTwoWaySplit
} from "../splits.js";

export const WithLongerPartials = withModules(
  backreferencesWith({ longestPartial: 1024 })
);

export function getValue(result: MatchResult<StreamRegexMatch>): string {
  return result.isMatch ? result.content[0] : result.content;
}

export function matchesOf(results: MatchResult<StreamRegexMatch>[]): string[] {
  return results.filter((r) => r.isMatch).map((r) => r.content[0]);
}

export function matchDetailsOf(pattern: RegExp, chunks: string[]) {
  return regexMatchDetailsOf(
    collectSearchStrategyResults(new RegexSearchStrategy(pattern), chunks)
  );
}

export function expectSameMatchesAtEverySplit(
  pattern: RegExp,
  haystack: string,
  expectedSegments?: CanonicalSegment[]
): void {
  const unsplit = collectCanonicalSearchStrategyResults(
    new RegexSearchStrategy(pattern),
    [haystack]
  );
  const expected = {
    segments: expectedSegments ?? unsplit.segments,
    details: matchDetailsOf(pattern, [haystack]),
    output: haystack
  };

  for (const chunks of everySplitOf(haystack)) {
    const { segments, output } = collectCanonicalSearchStrategyResults(
      new RegexSearchStrategy(pattern),
      chunks
    );
    const details = matchDetailsOf(pattern, chunks);
    // Compared as one object so a failure reports the offending split.
    expect({ chunks, segments, details, output }).toEqual({
      chunks,
      ...expected
    });
  }
}

export function nativeMatchCapturesOf(pattern: RegExp, haystack: string) {
  const global = new RegExp(pattern.source, `${pattern.flags}g`);
  return [...haystack.matchAll(global)]
    .filter((match) => match[0].length > 0)
    .map((match) => [...match]);
}

export function streamedMatchCapturesOf(pattern: RegExp, chunks: string[]) {
  return matchDetailsOf(pattern, chunks).map((detail) => detail.captures);
}

export function expectNativeCapturesAtEverySplit(
  pattern: RegExp,
  haystack: string
): void {
  const expected = nativeMatchCapturesOf(pattern, haystack);

  for (const chunks of everySplitOf(haystack)) {
    expect({
      chunks,
      captures: streamedMatchCapturesOf(pattern, chunks)
    }).toEqual({ chunks, captures: expected });
  }
}

export function expectSettledMatchesAreNative(
  pattern: RegExp,
  haystack: string
): void {
  const original = new RegExp(pattern.source, `${pattern.flags}y`);

  for (const chunks of everySplitOf(haystack)) {
    const settled = matchDetailsOf(pattern, chunks);
    for (const { captures, groups, streamIndices } of settled) {
      original.lastIndex = streamIndices[0];
      const native = original.exec(haystack);
      expect({ chunks, at: streamIndices[0], captures, groups }).toEqual({
        chunks,
        at: streamIndices[0],
        captures: native === null ? null : [...native],
        groups: native?.groups
      });
    }
  }
}

export function bufferingAtEveryTwoWaySplit(pattern: RegExp, haystack: string) {
  let peakBuffer = 0;
  let deferrals = 0;

  for (const chunks of everyTwoWaySplit(haystack).slice(1)) {
    const strategy = new RegexSearchStrategy(pattern);
    const state = strategy.createState();
    chunks.forEach((chunk, index) => {
      processChunkResults(strategy, chunk, state);
      peakBuffer = Math.max(peakBuffer, state.held.text.length);
      const isBoundary = index < chunks.length - 1;
      if (isBoundary && state.held.text.length > 0) deferrals++;
    });
  }

  return { peakBuffer, deferrals };
}

export function describeChunkInvariantCases(
  cases: {
    name: string;
    pattern: RegExp;
    haystack: string;
    expected: CanonicalSegment[];
  }[]
): void {
  cases.forEach(({ name, pattern, haystack, expected }) => {
    describe(name, () => {
      it("matches the non-streaming result when unsplit", () => {
        const { segments, output } = collectCanonicalSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          [haystack]
        );
        expect(segments).toEqual(expected);
        expect(output).toBe(haystack);
      });

      it("matches it at every two-way, three-way and per-character split", () => {
        expectSameMatchesAtEverySplit(pattern, haystack, expected);
      });

      it("reports the captures a non-streaming exec would, at every split", () => {
        expectNativeCapturesAtEverySplit(pattern, haystack);
      });

      it("only settles matches a non-streaming sticky exec would produce at the same index", () => {
        expectSettledMatchesAreNative(pattern, haystack);
      });
    });
  });
}
