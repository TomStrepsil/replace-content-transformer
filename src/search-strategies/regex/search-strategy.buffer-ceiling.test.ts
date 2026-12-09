import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import type { StreamRegexMatch } from "./types.js";
import type { BufferGuardOptions } from "../types.js";
import {
  asMatch,
  asText,
  collectCanonicalSearchStrategyResults,
  collectSearchStrategyResults,
  heldWhileDriving,
  processChunkResults,
  settleResults,
  sinkInto
} from "../../../test/utilities.js";
import type { MatchResult } from "../../../test/utilities.js";
import {
  chunksOf,
  everySplitOf,
  everyTwoWaySplit,
  splitsOnCodePoints
} from "../../../test/splits.js";

import { getValue, matchesOf } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("buffer ceiling", () => {
    const MAX_BUFFER_LENGTH = 100;
    const unbrokenRun = "a".repeat(250);
    const chunks = [
      unbrokenRun.slice(0, 64),
      unbrokenRun.slice(64, 128),
      unbrokenRun.slice(128, 192),
      unbrokenRun.slice(192)
    ];

    it("holds the whole run when it is shorter than the default ceiling", () => {
      const onGuardExceeded = vi.fn();
      const strategy = new RegexSearchStrategy(/\S+/, { onGuardExceeded });
      const state = strategy.createState();
      for (const chunk of chunks) processChunkResults(strategy, chunk, state);
      expect(state.held.text).toBe(unbrokenRun);
      expect(onGuardExceeded).not.toHaveBeenCalled();
    });

    it("releases a candidate still unresolved 64 Ki code units after its start, by default", () => {
      const onGuardExceeded = vi.fn();
      const strategy = new RegexSearchStrategy(/\S+/, { onGuardExceeded });
      const state = strategy.createState();
      processChunkResults(strategy, "a".repeat(65_536), state);
      expect(onGuardExceeded).not.toHaveBeenCalled();
      processChunkResults(strategy, "a", state);
      expect(onGuardExceeded).toHaveBeenCalledTimes(1);
    });

    it("lets output through an 8 MiB candidate in 16 KiB chunks under the default, rather than overflowing the stack", () => {
      const { longestHeld, reportedBeforeLastChunk } = heldWhileDriving(
        new RegexSearchStrategy(/(?:\w|-)+/),
        chunksOf("a-".repeat(4 * 1024 * 1024), 16 * 1024)
      );

      expect(reportedBeforeLastChunk).toBe(true);
      expect(longestHeld).toBeLessThanOrEqual(65_536);
    });

    it("searches an 8 MiB candidate arriving as one chunk under the default, rather than overflowing the stack", () => {
      const input = "a-".repeat(4 * 1024 * 1024);
      const { output } = collectSearchStrategyResults(
        new RegexSearchStrategy(/(?:\w|-)+/),
        [input]
      );

      expect(output).toBe(input);
    });

    it("passes an unbroken run through the limit at a time, matching what is left at the end of the stream", () => {
      const onGuardExceeded = vi.fn();
      const strategy = new RegexSearchStrategy(/\S+/, {
        maxBufferLength: MAX_BUFFER_LENGTH,
        onGuardExceeded
      });
      const state = strategy.createState();
      let peakBuffer = 0;
      for (const chunk of chunks) {
        processChunkResults(strategy, chunk, state);
        peakBuffer = Math.max(peakBuffer, state.held.text.length);
      }
      expect(peakBuffer).toBeLessThanOrEqual(MAX_BUFFER_LENGTH);
      expect(onGuardExceeded).toHaveBeenCalledTimes(2);
      expect(matchesOf(settleResults(strategy, state))).toEqual([
        "a".repeat(50)
      ]);
    });

    it("keeps the output lossless and stream indices true", () => {
      const strategy = new RegexSearchStrategy(/\S+/, {
        maxBufferLength: MAX_BUFFER_LENGTH
      });
      const { results, settledResults, output } = collectSearchStrategyResults(
        strategy,
        chunks
      );
      expect(output).toBe(unbrokenRun);
      for (const result of [...results, ...settledResults]) {
        if (!result.isMatch) continue;
        const [start, end] = result.streamIndices;
        expect(unbrokenRun.slice(start, end)).toBe(result.content[0]);
      }
    });

    it("leaves a pattern that settles within the ceiling unchanged", () => {
      const onGuardExceeded = vi.fn();
      const { results } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\{\{[^{}]*\}\}/, {
          maxBufferLength: MAX_BUFFER_LENGTH,
          onGuardExceeded
        }),
        ["a {{na", "me}} b"]
      );
      expect(matchesOf(results)).toEqual(["{{name}}"]);
      expect(onGuardExceeded).not.toHaveBeenCalled();
    });

    it("keeps what follows a match after a release for flush, when stopped there", () => {
      const input = "aXXb aXb aXb";
      const strategy = new RegexSearchStrategy(/a.*?b/, { maxBufferLength: 3 });
      const state = strategy.createState();
      const results: MatchResult<StreamRegexMatch>[] = [];
      strategy.processChunk(
        input,
        state,
        sinkInto(results, () => false)
      );
      const reported = results.map(getValue).join("");
      expect(reported).toBe("aXXb aXb");
      expect(reported + strategy.flush(state)).toBe(input);
    });

    it("searches the next chunk again after a release that reaches the end of what it holds", () => {
      const strategy = new RegexSearchStrategy(/\S+/, {
        maxBufferLength: 4,
        minCandidateLengthToBackOff: 1,
        bufferGrowthFactorBetweenEvaluations: 100
      });
      const state = strategy.createState();
      for (const chunk of ["xx", "x😀"])
        processChunkResults(strategy, chunk, state);
      const reported = processChunkResults(strategy, "a ", state).map(getValue);
      expect(reported).toEqual(["a", " "]);
    });

    it("resets its state on flush", () => {
      const strategy = new RegexSearchStrategy(/\S+/, {
        maxBufferLength: MAX_BUFFER_LENGTH
      });
      const state = strategy.createState();
      for (const chunk of chunks) processChunkResults(strategy, chunk, state);
      strategy.flush(state);
      expect(state).toEqual(strategy.createState());
    });

    const create = (pattern: RegExp) => (options: BufferGuardOptions) =>
      new RegexSearchStrategy(pattern, options);

    it.each([
      [
        "a match at the limit",
        /\{\{[^{}]*\}\}/,
        8,
        "a{{1234}}b",
        [asText("a"), asMatch("{{1234}}"), asText("b")],
        0
      ],
      [
        "a match one over the limit, whose rest cannot match",
        /\{\{[^{}]*\}\}/,
        8,
        "a{{12345}}b",
        [asText("a{{12345}}b")],
        1
      ],
      [
        "a candidate that fails past the limit, then a match after it",
        /\{\{[^{}]*\}\}/,
        4,
        "{{xxx{{}}",
        [asText("{{xxx"), asMatch("{{}}")],
        1
      ],
      [
        "a run released the limit at a time",
        /\S+/,
        5,
        "abcdefghij klm",
        [asText("abcde"), asMatch("fghij"), asText(" "), asMatch("klm")],
        1
      ],
      [
        "runs released more than once",
        /\S+/,
        5,
        "x abcdefghijklm nopqrstu v",
        [
          asMatch("x"),
          asText(" abcdefghij"),
          asMatch("klm"),
          asText(" nopqr"),
          asMatch("stu"),
          asText(" "),
          asMatch("v")
        ],
        3
      ],
      [
        "a run longer than the limit, whose rest matches",
        /\S+/,
        4,
        "abcdefg hij",
        [asText("abcd"), asMatch("efg"), asText(" "), asMatch("hij")],
        1
      ],
      [
        "a run longer than the limit at the end of the stream",
        /\S+/,
        4,
        "ab abcdefg",
        [asMatch("ab"), asText(" abcd"), asMatch("efg")],
        1
      ],
      [
        "an alternative's run longer than the limit",
        /a+|b+/,
        3,
        "aaaab bb",
        [asText("aaa"), asMatch("a"), asMatch("b"), asText(" "), asMatch("bb")],
        1
      ],
      [
        "a greedy body longer than the limit",
        /a.*b/,
        3,
        "axxb ab",
        [asText("axxb "), asMatch("ab")],
        1
      ],
      [
        "a lazy body longer than the limit",
        /a.*?b/,
        3,
        "axxb ab",
        [asText("axxb "), asMatch("ab")],
        1
      ],
      [
        "a match starting inside a released candidate",
        /<[^>]*>/,
        4,
        "<abcd<g>",
        [asText("<abcd"), asMatch("<g>")],
        1
      ],
      [
        "a quoted string over the limit, whose closing quote then pairs with the next",
        /"[^"]*"/,
        3,
        '"ab" "abcd" "x"',
        [
          asText('"ab'),
          asMatch('" "'),
          asText("abcd"),
          asMatch('" "'),
          asText('x"')
        ],
        1
      ],
      [
        "a quoted backreference over the limit, whose closing quote then opens a candidate",
        /(["'])(.*?)\1/,
        4,
        `"ab" 'abcd' "x"`,
        [asMatch('"ab"'), asText(` 'abcd' "x"`)],
        2
      ],
      [
        "a lookahead read past the limit",
        /\d+(?=px)/,
        3,
        "1234px 12px",
        [
          asText("123"),
          asMatch("4"),
          asText("px "),
          asMatch("12"),
          asText("px")
        ],
        1
      ],
      [
        "a pending alternative read past the limit",
        /a(?:xxxy|)/,
        3,
        "axxxz",
        [asText("axxxz")],
        1
      ],
      [
        "a pending alternative read past the limit, in a pattern with a backreference",
        /a(?:bc|)|(x)\1/,
        1,
        "abz",
        [asText("abz")],
        1
      ],
      [
        "a repeated backreference over the limit",
        /(a)\1+/,
        3,
        "aaaab aaa",
        [asText("aaaab "), asMatch("aaa")],
        1
      ],
      [
        "a match ending inside a surrogate pair, over the limit",
        /a./,
        1,
        "a😀b",
        [asText("a😀b")],
        1
      ],
      [
        "a zero-length match after a release",
        /a*/,
        2,
        "aaabaa ",
        [asText("aa"), asMatch("a"), asText("b"), asMatch("aa"), asText(" ")],
        1
      ],
      [
        "a limit of zero, under which nothing matches",
        /\S+/,
        0,
        "ab c",
        [asText("ab c")],
        3
      ]
    ])(
      "decides %s the same however the input is split",
      (_label, pattern, maxBufferLength, input, segments, calls) => {
        for (const chunks of everySplitOf(input)) {
          const onGuardExceeded = vi.fn();
          const strategy = create(pattern)({
            maxBufferLength,
            onGuardExceeded
          });
          expect(
            {
              ...collectCanonicalSearchStrategyResults(strategy, chunks),
              calls: onGuardExceeded.mock.calls
            },
            chunks.join("|")
          ).toEqual({
            segments,
            output: input,
            calls: Array.from({ length: calls }, () => [])
          });
        }
      }
    );

    it.each([
      ["releasing a candidate", "😀😀😀", 3, [asText("😀😀"), asMatch("😀")]],
      [
        "ending the window it searches",
        "a😀😀",
        2,
        [asText("a😀"), asMatch("😀")]
      ]
    ])(
      "never cuts a surrogate pair when %s",
      (_label, input, maxBufferLength, expected) => {
        for (const chunks of splitsOnCodePoints(input)) {
          expect(
            collectCanonicalSearchStrategyResults(
              create(/😀+/u)({ maxBufferLength }),
              chunks
            ).segments,
            chunks.join("|")
          ).toEqual(expected);
        }
      }
    );

    describe("with a backreference", () => {
      const lead = ".".repeat(36);
      const word = "a".repeat(100);
      const match = `${word}-${word}`;
      const tail = ".".repeat(300);
      const input = lead + match + tail;

      it("settles a shorter match unsplit where a search window ends more than 64 code units into what it repeats, as a chunk ending there would", () => {
        expect(
          collectCanonicalSearchStrategyResults(
            create(/(\w+)-\1/)({ maxBufferLength: 201 }),
            [input]
          ).segments
        ).toEqual([
          asText(lead + "a".repeat(35)),
          asMatch("a".repeat(65) + "-" + "a".repeat(65)),
          asText("a".repeat(35) + tail)
        ]);
      });

      it.each([
        [
          "a quote character",
          /(["'])[^"']*\1/,
          `'${"lorem ipsum ".repeat(100)}'`
        ],
        [
          "a tag name",
          /<(\w+)>[^<]*<\/\1>/,
          `<section>${"lorem ipsum ".repeat(100)}</section>`
        ]
      ])(
        "finds a match repeating %s around a long body however the input is split",
        (_label, pattern, match) => {
          const text = `${lead}${match}${tail}`;
          for (const chunks of [[text], ...everyTwoWaySplit(text)]) {
            expect(
              collectCanonicalSearchStrategyResults(
                create(pattern)({ maxBufferLength: 1250 }),
                chunks
              ).segments,
              `split after ${chunks[0].length}`
            ).toEqual([asText(lead), asMatch(match), asText(tail)]);
          }
        }
      );
    });

    it("defaults to a limit of 64 Ki code units, releasing a longer run and matching the rest", () => {
      const matchesIn = (length: number) =>
        collectSearchStrategyResults(new RegexSearchStrategy(/\S+/), [
          `${"x".repeat(length)} `
        ])
          .results.filter((result) => result.isMatch)
          .map((result) => getValue(result).length);

      expect(matchesIn(65_536)).toEqual([65_536]);
      expect(matchesIn(65_537)).toEqual([1]);
    });
  });
});
