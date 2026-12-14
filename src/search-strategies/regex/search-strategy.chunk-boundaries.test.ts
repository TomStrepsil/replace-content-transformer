import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import type { StreamRegexMatch } from "./types.js";
import PartialMatchRegExp from "regex-partial-match";
import {
  collectSearchStrategyResults,
  processChunkResults,
  settleResults,
  sinkInto
} from "../../../test/utilities.js";
import type { MatchResult } from "../../../test/utilities.js";

import { getValue, bufferingAtEveryTwoWaySplit } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("buffering at a chunk boundary", () => {
    it.each([
      {
        name: "a delimited span",
        pattern: /\{\{[^{}]*\}\}/,
        haystack: "a {{b}} c",
        peakBuffer: 5,
        deferrals: 5
      },
      {
        name: "a run of non-whitespace",
        pattern: /\S+/,
        haystack: "hello world",
        peakBuffer: 5,
        deferrals: 9
      },
      {
        name: "a trailing unbounded quantifier",
        pattern: /foo.+/,
        haystack: "foo bar",
        peakBuffer: 7,
        deferrals: 6
      },
      {
        name: "an eager quantifier",
        pattern: /[A-Z]+/,
        haystack: "please MATCH this",
        peakBuffer: 5,
        deferrals: 5
      },
      {
        name: "a literal that nothing could extend",
        pattern: /END/,
        haystack: "xxENDyy",
        peakBuffer: 3,
        deferrals: 3
      },
      {
        name: "a fixed-width date",
        pattern: /\d{4}-\d{2}-\d{2}/,
        haystack: "on 2024-06-15 ok",
        peakBuffer: 10,
        deferrals: 10
      }
    ])(
      "$name: buffers $peakBuffer at most and defers $deferrals times across every two-way split",
      ({ pattern, haystack, peakBuffer, deferrals }) => {
        expect(bufferingAtEveryTwoWaySplit(pattern, haystack)).toEqual({
          peakBuffer,
          deferrals
        });
      }
    );
  });
  describe("incomplete matches held until the end of the stream", () => {
    const testCases = [
      {
        name: "partial match at end - one character",
        pattern: /OLD/,
        chunks: ["text O"],
        expectedYields: [{ isMatch: false, content: "text " }],
        expectedFlush: "O"
      },
      {
        name: "partial match at end - two characters",
        pattern: /OLD/,
        chunks: ["text OL"],
        expectedYields: [{ isMatch: false, content: "text " }],
        expectedFlush: "OL"
      },
      {
        name: "partial match at end - longest partial",
        pattern: /ABCDEF/,
        chunks: ["text ABCD"],
        expectedYields: [{ isMatch: false, content: "text " }],
        expectedFlush: "ABCD"
      },
      {
        name: "haystack is prefix of pattern",
        pattern: /LONGPATTERN/,
        chunks: ["LONG"],
        expectedYields: [],
        expectedFlush: "LONG"
      },
      {
        name: "overlapping pattern ends incomplete",
        pattern: /OLD/,
        chunks: ["OLOL"],
        expectedYields: [{ isMatch: false, content: "OL" }],
        expectedFlush: "OL"
      }
    ];

    testCases.forEach(
      ({ name, pattern, chunks, expectedYields, expectedFlush }) => {
        test(name, () => {
          const { results, settled } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            chunks
          );
          expect(results).toEqual(expectedYields);
          expect(settled).toBe(expectedFlush);
        });
      }
    );
  });
  describe("multiple matches across chunks", () => {
    const testCases = [
      {
        name: "two complete matches in separate chunks",
        pattern: /OLD/,
        chunks: ["First OLD", " and second OLD"],
        expected: [
          { isMatch: false, content: "First " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " and second " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) }
        ]
      },
      {
        name: "match at end of first chunk, match at start of second",
        pattern: /OLD/,
        chunks: ["First OLD", "OLD second"],
        expected: [
          { isMatch: false, content: "First " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " second" }
        ]
      },
      {
        name: "cross-boundary match followed by same-chunk match",
        pattern: /OLD/,
        chunks: ["First O", "LD and OLD"],
        expected: [
          { isMatch: false, content: "First " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " and " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) }
        ]
      }
    ];

    testCases.forEach(({ name, pattern, chunks, expected }) => {
      test(name, () => {
        const { results, settledResults } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          chunks
        );

        expect([...results, ...settledResults]).toMatchObject(expected);
      });
    });
  });
  describe("settling at end of stream", () => {
    it("emits a match the stream ended on, rather than flushing it as text", () => {
      const { results, settledResults } = collectSearchStrategyResults(
        new RegexSearchStrategy(/abc|b/),
        ["ab"]
      );
      expect(results).toEqual([]);
      expect(settledResults).toMatchObject([
        { isMatch: false, content: "a" },
        { isMatch: true, content: expect.arrayContaining(["b"]) }
      ]);
    });

    it("maps capture-group and `d`-flag indices of a settled match onto the stream", () => {
      const { results, settledResults } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\{\{(?<name>\w+)\}\}/d),
        ["prefix ", "{{value}}"]
      );

      expect(results.some((result) => result.isMatch)).toBe(false);
      const match = settledResults.find((result) => result.isMatch);
      expect(match).toMatchObject({
        isMatch: true,
        streamIndices: [7, 16]
      });
      const content = (match as { content: StreamRegexMatch }).content;
      expect(content.groups?.name).toBe("value");
      expect(content.indices?.[0]).toEqual([7, 16]);
      expect(content.indices?.groups?.name).toEqual([9, 14]);
    });

    it("reports stream offsets and sets match.input to undefined for matches in any chunk", () => {
      const { results, settledResults } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\{\{(?<name>\w+)\}\}/d),
        ["{{first}} and ", "then {{value}}"]
      );

      const matches = [...results, ...settledResults].filter(
        (result) => result.isMatch
      );
      expect(matches).toHaveLength(2);
      for (const match of matches) {
        expect(match.content.index).toBe(match.content.indices?.[0]?.[0]);
        expect(match.content).toHaveProperty("input", undefined);
      }
      expect(matches.map((match) => match.content.index)).toEqual([0, 19]);
    });

    it("emits content that never became a match as one trailing non-match segment", () => {
      const { results, settledResults } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\{\{\w+\}\}/),
        ["a {{b}} and {{unclo"]
      );
      expect(results).toMatchObject([
        { isMatch: false, content: "a " },
        { isMatch: true, content: expect.arrayContaining(["{{b}}"]) },
        { isMatch: false, content: " and " }
      ]);
      expect(settledResults).toEqual([{ isMatch: false, content: "{{unclo" }]);
    });

    it("settles a match that was deferred across a chunk boundary, onto the right stream offset", () => {
      const pattern = /foo.?bar|o/;
      const chunks = ["x f", "o"];
      expect(pattern.exec(chunks.join(""))?.[0]).toBe("o");

      const { results, settledResults, output } = collectSearchStrategyResults(
        new RegexSearchStrategy(pattern),
        chunks
      );

      expect(results).toEqual([{ isMatch: false, content: "x " }]);
      expect(settledResults).toMatchObject([
        { isMatch: false, content: "f" },
        {
          isMatch: true,
          content: expect.arrayContaining(["o"]),
          streamIndices: [3, 4]
        }
      ]);
      expect(output).toBe(chunks.join(""));
    });

    it("yields nothing when the buffer is empty", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();
      expect(settleResults(strategy, state)).toEqual([]);
    });
  });
  describe("the partial-match contract the scan relies on", () => {
    it("reports a zero-length match at end-of-haystack when nothing viable remains, rather than null", () => {
      const partial = new PartialMatchRegExp(/OLD/);
      const match = partial.exec("zzz");
      expect(match).not.toBeNull();
      expect(match![0]).toBe("");
      expect(match!.index).toBe(3);
    });

    it("reports an incomplete match only where it reaches end-of-haystack", () => {
      const partial = new PartialMatchRegExp(/OLD/);
      const truncated = partial.exec("xxOL")!;
      expect(truncated[0]).toBe("OL");
      expect(truncated.index + truncated[0].length).toBe(4);

      const settled = partial.exec("xxOLDyy")!;
      expect(settled[0]).toBe("OLD");
      expect(settled.index + settled[0].length).toBeLessThan(7);
    });

    it.each([
      { name: "a static pattern", pattern: /OLD/, haystack: "xxOLDyy" },
      { name: "a lookahead pattern", pattern: /a(?=bc)/, haystack: "xxabcyy" }
    ])(
      "consults the partial-match regex once per scan iteration and never the original, for $name",
      ({ pattern, haystack }) => {
        const strategy = new RegexSearchStrategy(pattern);
        const state = strategy.createState();
        const originalExec = vi.spyOn(pattern, "exec");
        const partialExec = vi.spyOn(PartialMatchRegExp.prototype, "exec");
        try {
          const results = processChunkResults(strategy, haystack, state);
          const matchCount = results.filter((result) => result.isMatch).length;
          const scanIterations = matchCount + 1;
          expect(partialExec).toHaveBeenCalledTimes(scanIterations);
          expect(originalExec).not.toHaveBeenCalled();
        } finally {
          vi.restoreAllMocks();
        }
      }
    );

    it("passes the remainder through if the partial regex ever reports no match at all", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();
      vi.spyOn(PartialMatchRegExp.prototype, "exec").mockReturnValue(null);
      try {
        const results = processChunkResults(strategy, "anything", state);
        expect(results).toEqual([{ isMatch: false, content: "anything" }]);
        expect(state.held.text).toBe("");
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
  describe("what it holds for flush", () => {
    it("holds nothing with no matches", () => {
      const strategy = new RegexSearchStrategy(/{{.+?}}/s);
      const state = strategy.createState();

      expect(processChunkResults(strategy, "Text with ", state)).toEqual([
        { isMatch: false, content: "Text with " }
      ]);
      expect(strategy.flush(state)).toBe("");
    });

    it("holds a partial match", () => {
      const strategy = new RegexSearchStrategy(/{{.+?}}/s);
      const state = strategy.createState();

      expect(processChunkResults(strategy, "Text with {", state)).toEqual([
        { isMatch: false, content: "Text with " }
      ]);
      expect(strategy.flush(state)).toBe("{");
    });

    it("holds the rest of the chunk when stopped at a match", () => {
      const strategy = new RegexSearchStrategy(/{{.+?}}/s);
      const state = strategy.createState();
      const outputs: MatchResult<StreamRegexMatch>[] = [];

      strategy.processChunk(
        "Text with {{ something }} and {{ something more }}",
        state,
        sinkInto(outputs, () => false)
      );

      expect(outputs).toMatchObject([
        { isMatch: false, content: "Text with " },
        { isMatch: true, content: expect.arrayContaining(["{{ something }}"]) }
      ]);
      expect(strategy.flush(state)).toBe(" and {{ something more }}");
    });

    it("holds what was held plus the chunk exactly once when the scan throws", () => {
      const strategy = new RegexSearchStrategy(/\{\{[^{}]*\}\}/);
      const state = strategy.createState();
      const results: MatchResult<StreamRegexMatch>[] = [];
      strategy.processChunk("x {{ab", state, sinkInto(results));
      vi.spyOn(PartialMatchRegExp.prototype, "exec").mockImplementation(() => {
        throw new RangeError("Maximum call stack size exceeded");
      });
      try {
        expect(() =>
          strategy.processChunk("cd", state, sinkInto(results))
        ).toThrow(RangeError);
      } finally {
        vi.restoreAllMocks();
      }

      expect(strategy.flush(state)).toBe("{{abcd");
    });
  });
  describe("stopping early", () => {

    it("leaves the unsettled rest for flush when settle is stopped after a match", () => {
      const strategy = new RegexSearchStrategy(/"[^"]*"|\w+/);
      const state = strategy.createState();
      const reported = processChunkResults(strategy, 'x "y z', state);

      strategy.settle(
        state,
        sinkInto(reported, () => false)
      );

      expect(reported.map((result) => getValue(result)).join("")).toBe('x "y');
      expect(strategy.flush(state)).toBe(" z");
    });

    it("carries on where it stopped when settle is called again", () => {
      const strategy = new RegexSearchStrategy(/"[^"]*"|\w+/);
      const state = strategy.createState();
      processChunkResults(strategy, 'x "y z', state);
      strategy.settle(
        state,
        sinkInto([], () => false)
      );

      expect(settleResults(strategy, state)).toEqual([
        { isMatch: false, content: " " },
        {
          isMatch: true,
          content: expect.arrayContaining(["z"]),
          streamIndices: [5, 6]
        }
      ]);
      expect(strategy.flush(state)).toBe("");
    });

    it("settles nothing when flushed first", () => {
      const strategy = new RegexSearchStrategy(/"[^"]*"|\w+/);
      const state = strategy.createState();
      processChunkResults(strategy, 'x "y z', state);

      expect(strategy.flush(state)).toBe('"y z');
      expect(settleResults(strategy, state)).toEqual([]);
    });

    it("settles nothing when flushed first while stopped at a match", () => {
      const strategy = new RegexSearchStrategy(/a/);
      const state = strategy.createState();
      strategy.processChunk("aa!", state, { reportText() {}, reportMatch: () => false });

      expect(strategy.flush(state)).toBe("a!");
      expect(settleResults(strategy, state)).toEqual([]);
    });
  });
});
