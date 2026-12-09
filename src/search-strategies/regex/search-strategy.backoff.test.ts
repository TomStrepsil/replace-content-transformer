import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import type { RegexSearchStrategyOptions } from "./types.js";
import PartialMatchRegExp from "regex-partial-match";
import { collectSearchStrategyResults } from "../../../test/utilities.js";
import { chunksOf } from "../../../test/splits.js";

import { getValue, matchesOf, matchDetailsOf } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("re-evaluating a growing candidate", () => {
    const CHUNK_LENGTH = 64;
    const unbrokenRun = "a".repeat(20_000);

    const inChunks = (haystack: string) => chunksOf(haystack, CHUNK_LENGTH);

    it("scans the buffer a logarithmic number of times, not once per chunk", () => {
      const exec = vi.spyOn(PartialMatchRegExp.prototype, "exec");
      try {
        collectSearchStrategyResults(
          new RegexSearchStrategy(/\S+/),
          inChunks(unbrokenRun)
        );
        expect(exec.mock.calls.length).toBeLessThan(
          inChunks(unbrokenRun).length / 4
        );
      } finally {
        exec.mockRestore();
      }
    });

    it("emits the same matches and stream indices as the unsplit input", () => {
      const haystack = `${unbrokenRun} tail ${unbrokenRun}`;
      expect(matchDetailsOf(/\S+/, inChunks(haystack))).toEqual(
        matchDetailsOf(/\S+/, [haystack])
      );
    });

    it("settles a candidate completed while evaluation was being skipped, at the latest at the end of the stream", () => {
      const haystack = `${unbrokenRun} next`;
      const { results, settledResults, output } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\S+/),
        inChunks(haystack)
      );
      expect(output).toBe(haystack);
      expect(
        [...results, ...settledResults]
          .filter((result) => result.isMatch)
          .map((result) => getValue(result).length)
      ).toEqual([unbrokenRun.length, "next".length]);
    });

    it("backs off sooner when given a lower threshold", () => {
      const exec = vi.spyOn(PartialMatchRegExp.prototype, "exec");
      const scansWith = (minCandidateLengthToBackOff: number) => {
        exec.mockClear();
        collectSearchStrategyResults(
          new RegexSearchStrategy(/\S+/, { minCandidateLengthToBackOff }),
          inChunks(unbrokenRun)
        );
        return exec.mock.calls.length;
      };
      try {
        expect(scansWith(CHUNK_LENGTH)).toBeLessThan(scansWith(8192));
      } finally {
        exec.mockRestore();
      }
    });

    it("backs off from 1024 code units, growing by a factor of 2, by default", () => {
      const exec = vi.spyOn(PartialMatchRegExp.prototype, "exec");
      const scansWith = (options: RegexSearchStrategyOptions) => {
        exec.mockClear();
        collectSearchStrategyResults(new RegexSearchStrategy(/\S+/, options), inChunks(unbrokenRun));
        return exec.mock.calls.length;
      };
      try {
        expect(scansWith({})).toBe(
          scansWith({ minCandidateLengthToBackOff: 1024, bufferGrowthFactorBetweenEvaluations: 2 })
        );
      } finally {
        exec.mockRestore();
      }
    });

    it.each([
      "minCandidateLengthToBackOff",
      "bufferGrowthFactorBetweenEvaluations"
    ])("keeps the default when %s is passed as undefined", (option) => {
      const exec = vi.spyOn(PartialMatchRegExp.prototype, "exec");
      const scansWith = (options: RegexSearchStrategyOptions) => {
        exec.mockClear();
        collectSearchStrategyResults(
          new RegexSearchStrategy(/\S+/, options),
          inChunks(unbrokenRun)
        );
        return exec.mock.calls.length;
      };
      try {
        expect(scansWith({ [option]: undefined })).toBe(scansWith({}));
      } finally {
        exec.mockRestore();
      }
    });

    it("scans less often when given a larger growth factor", () => {
      const exec = vi.spyOn(PartialMatchRegExp.prototype, "exec");
      const scansWith = (bufferGrowthFactorBetweenEvaluations: number) => {
        exec.mockClear();
        collectSearchStrategyResults(
          new RegexSearchStrategy(/\S+/, {
            bufferGrowthFactorBetweenEvaluations
          }),
          inChunks(unbrokenRun)
        );
        return exec.mock.calls.length;
      };
      try {
        expect(scansWith(4)).toBeLessThan(scansWith(2));
      } finally {
        exec.mockRestore();
      }
    });

    it("still evaluates every chunk for a short pending candidate", () => {
      const { results } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\{\{[^{}]*\}\}/),
        ["{{na", "me}} b"]
      );
      expect(matchesOf(results)).toEqual(["{{name}}"]);
    });
  });
});
