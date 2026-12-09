import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import PartialMatchRegExp from "regex-partial-match";
import {
  processChunkResults,
  settleResults
} from "../../../test/utilities.js";

import { WithLongerPartials } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("validation", () => {
    it("rejects an unsupported construct in the regex it is given", () => {
      expect(() => new RegexSearchStrategy(/a(?!b)/)).toThrow("negative lookaheads are not supported");
    });

    it("rejects an unsupported construct in a PartialMatchRegExp it is given", () => {
      expect(() => new RegexSearchStrategy(new PartialMatchRegExp(/a$/))).toThrow("the ^ and $ anchors are not supported");
    });

    it("searches with a PartialMatchRegExp it is given, as it is", () => {
      const partial = new WithLongerPartials(/(\w+)-\1/);
      const exec = vi.spyOn(partial, "exec");
      const strategy = new RegexSearchStrategy(partial);
      processChunkResults(strategy, "ab-ab", strategy.createState());
      expect(exec).toHaveBeenCalled();
    });

    it.each([
      { option: "minCandidateLengthToBackOff", value: -1, minimum: 0 },
      { option: "bufferGrowthFactorBetweenEvaluations", value: 0.5, minimum: 1 }
    ])("rejects $option below $minimum", ({ option, value, minimum }) => {
      expect(() => new RegexSearchStrategy(/x/, { [option]: value })).toThrow(
        `${option} must be a number of at least ${minimum} (or Infinity), received ${value}`
      );
    });

    it("accepts the backoff options when they are not supplied", () => {
      expect(() => new RegexSearchStrategy(/x/, {})).not.toThrow();
    });
  });
  describe("matchToString", () => {
    it("returns the full matched string (match[0])", () => {
      const strategy = new RegexSearchStrategy(/hello/);
      const state = strategy.createState();
      const results = processChunkResults(strategy, "say hello world", state);
      const match = results.find((r) => r.isMatch)!;
      expect(strategy.matchToString(match.content)).toBe("hello");
    });

    it("returns the full match, not a capture group", () => {
      const strategy = new RegexSearchStrategy(/(\w+)@(\w+)/);
      const state = strategy.createState();
      const results = [
        ...processChunkResults(strategy, "user@example", state),
        ...settleResults(strategy, state)
      ];
      const match = results.find((r) => r.isMatch)!;
      expect(strategy.matchToString(match.content)).toBe("user@example");
    });
  });
});
