import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import type { StreamRegexMatch } from "./types.js";
import { collectSearchStrategyResults } from "../../../test/utilities.js";
import type { MatchResult } from "../../../test/utilities.js";

import { getValue, matchesOf } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("zero-length matches", () => {
    const reassemble = (
      results: MatchResult<StreamRegexMatch>[],
      flush: string
    ): string =>
      results.map((r) => (r.isMatch ? r.content[0] : r.content)).join("") +
      flush;

    const emptyPattern = new RegExp("");

    const zeroLengthPatterns: [name: string, pattern: RegExp][] = [
      ["empty pattern", emptyPattern],
      ["empty group", /(?:)/],
      ["optional atom", /a?/],
      ["star quantifier", /a*/],
      ["counted from zero", /a{0,2}/],
      ["empty alternation branch", /x|/],
      ["positive lookahead", /(?=a)/]
    ];

    describe.each(zeroLengthPatterns)("%s: %s", (_name, pattern) => {
      const input = "xaybz";

      it("terminates instead of looping forever, bounded so a regression fails the test rather than exhausting the heap and killing the worker", () => {
        expect(() =>
          collectSearchStrategyResults(new RegexSearchStrategy(pattern), [
            input
          ])
        ).not.toThrow();
      });

      it("terminates when the input is split", () => {
        for (let i = 1; i < input.length; i++) {
          expect(() =>
            collectSearchStrategyResults(new RegexSearchStrategy(pattern), [
              input.slice(0, i),
              input.slice(i)
            ])
          ).not.toThrow();
        }
      });

      it("never yields an empty match, so replacement functions are never invoked with one", () => {
        for (let i = 1; i < input.length; i++) {
          const { results } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            [input.slice(0, i), input.slice(i)]
          );
          expect(matchesOf(results)).not.toContain("");
        }
      });

      it("is lossless however the input is split", () => {
        const whole = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          [input]
        );
        expect(reassemble(whole.results, whole.settled)).toBe(input);

        for (let i = 1; i < input.length; i++) {
          const { results, settled } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            [input.slice(0, i), input.slice(i)]
          );
          expect(reassemble(results, settled)).toBe(input);
        }
      });
    });

    describe("documented semantics", () => {
      const cases: [pattern: RegExp, input: string][] = [
        [/a?/, "xaybaaz"],
        [/a*/, "xaayaz"],
        [/\d*/, "a12b3c"],
        [/(ab)?/, "xabyab"],
        [/(ab)*/, "xababyab"],
        [/x|/, "axbxc"],
        [/a?b?/, "xaybzabq"],
        [/(?=a)/, "xaxa"],
        [/(?:)/, "abc"],
        [/(foo)?bar/, "xfoobarybar"],
        [/-?\d+/, "a-12b3"],
        [/(\w+)?;/, "a;bc;"]
      ];

      it.each(cases)(
        "%s matches as matchAll minus empty matches",
        (pattern, input) => {
          const { results, settledResults } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            [input]
          );
          const expected = [
            ...input.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))
          ]
            .map((m) => m[0])
            .filter((m) => m !== "");

          // A match ending at end-of-input is deferred while it could still
          // grow, and settled by flush() once nothing more can arrive.
          expect(matchesOf([...results, ...settledResults])).toEqual(expected);
        }
      );

      it("never matches at all when the pattern can only ever match empty, failing silently by design", () => {
        for (const pattern of [emptyPattern, /(?:)/, /(?=a)/]) {
          const { results } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            ["abc"]
          );
          expect(matchesOf(results)).toEqual([]);
        }
      });
    });

    describe("chunk boundaries", () => {
      it("buffers a nullable pattern split mid-token, rather than advancing past the zero-length match and destroying a match more input would have completed", () => {
        const { results, settled, settledResults } =
          collectSearchStrategyResults(new RegexSearchStrategy(/(ab)?/), [
            "a",
            "b"
          ]);
        expect(matchesOf([...results, ...settledResults])).toEqual(["ab"]);
        expect(reassemble(results, settled)).toBe("ab");
      });

      it("yields the same matches at every split point", () => {
        const input = "xabyab";
        const allMatchesOf = (chunks: string[]) => {
          const { results, settledResults } = collectSearchStrategyResults(
            new RegexSearchStrategy(/(ab)?/),
            chunks
          );
          return matchesOf([...results, ...settledResults]);
        };

        const whole = allMatchesOf([input]);
        expect(whole).toEqual(["ab", "ab"]);

        for (let i = 1; i < input.length; i++) {
          expect(allMatchesOf([input.slice(0, i), input.slice(i)])).toEqual(
            whole
          );
        }
      });

      it("matches a nullable pattern as its non-nullable equivalent at every split point, including inside a run", () => {
        const input = "a12b3c";
        const allMatchesOf = (pattern: RegExp, chunks: string[]) => {
          const { results, settledResults } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            chunks
          );
          return matchesOf([...results, ...settledResults]);
        };

        for (let i = 1; i < input.length; i++) {
          const chunks = [input.slice(0, i), input.slice(i)];
          expect(allMatchesOf(/\d*/, chunks)).toEqual(
            allMatchesOf(/\d+/, chunks)
          );
        }
      });

      it("passes the character through and advances when no partial match could grow from that position", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(/(ab)?/),
          ["xy"]
        );
        expect(matchesOf(results)).toEqual([]);
        expect(reassemble(results, settled)).toBe("xy");
      });
    });

    it("emits preceding text as a non-match before buffering, when the partial that preempts a zero-length match starts partway through the chunk", () => {
      const { results, settled } = collectSearchStrategyResults(
        new RegexSearchStrategy(/(?=a)(ab)?/),
        ["ba"]
      );

      expect(results).toEqual([{ isMatch: false, content: "b" }]);
      expect(settled).toBe("a");
    });

    it("completes that buffered partial into a real match once the rest arrives", () => {
      const { results, settledResults } = collectSearchStrategyResults(
        new RegexSearchStrategy(/(?=a)(ab)?/),
        ["ba", "b"]
      );

      expect([...results, ...settledResults]).toMatchObject([
        { isMatch: false, content: "b" },
        { isMatch: true, content: expect.objectContaining({ 0: "ab" }) }
      ]);
    });

    it("emits the text before a skipped zero-length match and the skipped code unit as a single non-match yield, unlike the separate yields a real match produces", () => {
      const { results, settled } = collectSearchStrategyResults(
        new RegexSearchStrategy(/(?=a)/),
        ["xa"]
      );

      expect(results).toEqual([{ isMatch: false, content: "xa" }]);
      expect(settled).toBe("");
    });

    describe("surrogate pairs", () => {
      const splitsSurrogatePair = (segment: string): boolean =>
        /[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(segment);
      const segmentsOf = (results: MatchResult<StreamRegexMatch>[]) =>
        results.map(getValue);
      const input = "x\u{1F600}a\u{1F600}\u{1F600}y";

      it.each([/a?/, /a*/, /a*/u, /(?:)/, /x|/v])(
        "advances %s past a whole surrogate pair, so no non-match segment ends between the two halves of an astral character, which a chunk-by-chunk encoder would turn into U+FFFD",
        (pattern) => {
          for (const chunks of [[input], [...input]]) {
            const { results, settled, settledResults } =
              collectSearchStrategyResults(
                new RegexSearchStrategy(pattern),
                chunks
              );

            expect(
              segmentsOf([...results, ...settledResults]).filter(
                splitsSurrogatePair
              )
            ).toEqual([]);
            expect(reassemble(results, settled)).toBe(input);
          }
        }
      );

      it("advances past a whole surrogate pair when settle decides held-back content containing one", () => {
        const { results, settledResults } = collectSearchStrategyResults(
          new RegexSearchStrategy(/(?:a\u{1F600}b)?/u),
          ["xa\u{1F600}"]
        );

        expect(segmentsOf(results)).toEqual(["x"]);
        expect(segmentsOf(settledResults)).toEqual(["a", "\u{1F600}"]);
      });
    });

    it("leaves non-nullable patterns untouched", () => {
      const { results, settled } = collectSearchStrategyResults(
        new RegexSearchStrategy(/\{\{(\w+)\}\}/),
        ["a {{na", "me}} b"]
      );
      expect(matchesOf(results)).toEqual(["{{name}}"]);
      expect(reassemble(results, settled)).toBe("a {{name}} b");
    });
  });
});
