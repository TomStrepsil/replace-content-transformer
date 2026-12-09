import {
  StringAnchorSearchStrategy,
  RegexSearchStrategy
} from "./search-strategies/index.js";
import { searchStrategyFactory } from "./search-strategy-factory.js";
import { describe, it, expect, expectTypeOf, vi } from "vitest";
import { collectCanonicalSearchStrategyResults, asMatch, asText } from "../test/utilities.js";

describe("search strategy factory", () => {
  describe("given a RegExp needle", () => {
    it("creates RegexSearchStrategy", () => {
      const strategy = searchStrategyFactory(/b\d/);

      expect(strategy).toBeInstanceOf(RegexSearchStrategy);
      expect(collectCanonicalSearchStrategyResults(strategy, ["ab1c"]).segments).toEqual([
        asText("a"),
        asMatch("b1"),
        asText("c")
      ]);
    });

    it("passes the options on, the backoff options included", () => {
      const onGuardExceeded = vi.fn();
      const strategy = searchStrategyFactory(/\S+/, { maxBufferLength: 3, onGuardExceeded, minCandidateLengthToBackOff: 10 });

      collectCanonicalSearchStrategyResults(strategy, ["abcd "]);

      expect(onGuardExceeded).toHaveBeenCalledOnce();
      expect(() => searchStrategyFactory(/x/, { minCandidateLengthToBackOff: -1 })).toThrow("minCandidateLengthToBackOff");
    });
  });

  describe("given a string needle", () => {
    it("creates StringAnchorSearchStrategy, passing the needle", () => {
      const strategy = searchStrategyFactory("b.");

      expect(strategy).toBeInstanceOf(StringAnchorSearchStrategy);
      expect(collectCanonicalSearchStrategyResults(strategy, ["abcb.d"]).segments).toEqual([
        asText("abc"),
        asMatch("b."),
        asText("d")
      ]);
    });

    it("passes the options on", () => {
      expect(() => searchStrategyFactory("{{x}}", { maxBufferLength: 4 })).toThrow("maxBufferLength must be a number of at least 5");
      expect(() => searchStrategyFactory("{{x}}", { maxBufferLength: 5 })).not.toThrow();
    });
  });

  describe("given a string array needle", () => {
    it("creates StringAnchorSearchStrategy, passing the array", () => {
      const strategy = searchStrategyFactory(["{{", "}}"]);

      expect(strategy).toBeInstanceOf(StringAnchorSearchStrategy);
      expect(collectCanonicalSearchStrategyResults(strategy, ["a{{x}}b"]).segments).toEqual([
        asText("a"),
        asMatch("{{x}}"),
        asText("b")
      ]);
    });
  });

  describe("types", () => {
    it("returns the strategy built for the needle's type", () => {
      expectTypeOf(searchStrategyFactory(/x/)).toEqualTypeOf<RegexSearchStrategy>();
      expectTypeOf(searchStrategyFactory("x")).toEqualTypeOf<StringAnchorSearchStrategy>();
      expectTypeOf(
        searchStrategyFactory(["x"] as string | string[] | RegExp)
      ).toEqualTypeOf<RegexSearchStrategy | StringAnchorSearchStrategy>();
    });

    it("takes the backoff options only for a RegExp needle", () => {
      searchStrategyFactory(/x/, { minCandidateLengthToBackOff: 10 });
      // @ts-expect-error a backoff option does nothing for a string needle
      searchStrategyFactory("x", { minCandidateLengthToBackOff: 10 });
      // @ts-expect-error nor for a needle that may be a string
      searchStrategyFactory(/x/ as string | RegExp, { minCandidateLengthToBackOff: 10 });
    });
  });
});
