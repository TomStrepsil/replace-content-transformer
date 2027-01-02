import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import {
  collectCanonicalSearchStrategyResults,
  collectSearchStrategyResults
} from "../../../test/utilities.js";
import { everyTwoWaySplit } from "../../../test/splits.js";

import { WithLongerPartials, expectSameMatchesAtEverySplit, describeChunkInvariantCases } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("backreference streaming scenarios", () => {
    describe("numbered backreference matching a repeated token", () => {
      const pattern = /(.+?) \1/;

      it("matches when the repeated word is split across chunks", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["foo f", "oo bar"]
        );
        expect(results).toMatchObject([
          { isMatch: true, content: expect.arrayContaining(["foo foo"]) }
        ]);
        expect(settled).toBe(" bar");
      });

      it("matches when the chunk boundary falls between the delimiter and the second occurrence", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["foo ", "foo bar"]
        );
        expect(results).toMatchObject([
          { isMatch: true, content: expect.arrayContaining(["foo foo"]) }
        ]);
        expect(settled).toBe(" bar");
      });

      it("matches the same at every two-way, three-way and per-character split", () => {
        expectSameMatchesAtEverySplit(pattern, "foo foo bar", [
          { isMatch: true, text: "foo foo" },
          { isMatch: false, text: " bar" }
        ]);
      });
    });

    describe("named backreference", () => {
      const pattern = /(?<word>\w+) \k<word>/;

      it("matches when the repeated word is split across chunks", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["hello hel", "lo world"]
        );
        expect(results).toMatchObject([
          {
            isMatch: true,
            content: expect.objectContaining({
              [0]: "hello hello",
              groups: { word: "hello" }
            })
          },
          { isMatch: false, content: " " }
        ]);

        expect(settled).toBe("world");
      });
    });

    describe("matched tags recipe (HTML/XML-style)", () => {
      const pattern = /<([a-zA-Z][\w:-]*)>[^<]*?<\/\1>/;

      it("matches a tag pair whose name, content, and close are each split across chunks", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["<esi:", "include>bo", "dy</esi:in", "clude>tail"]
        );
        expect(results).toMatchObject([
          {
            isMatch: true,
            content: expect.arrayContaining(["<esi:include>body</esi:include>"])
          },
          { isMatch: false, content: "tail" }
        ]);
        expect(settled).toBe("");
      });

      it("captures the tag name via the backreference group", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["<div>", "hello", "</div>", " world"]
        );
        const match = results.find((r) => r.isMatch);
        expect(match).toMatchObject({
          content: expect.objectContaining({ 0: "<div>hello</div>", 1: "div" })
        });

        expect(results).toContainEqual({ isMatch: false, content: " world" });
        expect(settled).toBe("");
      });

      it("rejects a mismatched closing tag without buffering indefinitely", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["<div>hello</wr", "ong>"]
        );
        expect(results).toMatchObject([
          { isMatch: false, content: "<div>hello</wr" },
          { isMatch: false, content: "ong>" }
        ]);
        expect(settled).toBe("");
      });

      it("does not confuse the tag name between two consecutive matches", () => {
        const { results, settled } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          ["<a>1</a> and <b", ">2</b> done"]
        );
        const matches = results.filter((r) => r.isMatch);
        expect(matches).toHaveLength(2);
        expect(matches[0]).toMatchObject({
          content: expect.objectContaining({ 0: "<a>1</a>", 1: "a" })
        });
        expect(matches[1]).toMatchObject({
          content: expect.objectContaining({ 0: "<b>2</b>", 1: "b" })
        });
        expect(settled).toBe("");
      });

      it("matches the same at every two-way, three-way and per-character split", () => {
        expectSameMatchesAtEverySplit(
          pattern,
          "head <esi:include>body</esi:include> tail",
          [
            { isMatch: false, text: "head " },
            { isMatch: true, text: "<esi:include>body</esi:include>" },
            { isMatch: false, text: " tail" }
          ]
        );
      });
    });

    describe("top-level alternatives sharing a prefix", () => {
      describeChunkInvariantCases([
        {
          name: "the shorter alternative first",
          pattern: /(ab)\1|(abc)\2/,
          haystack: "abcabc",
          expected: [{ isMatch: true, text: "abcabc" }]
        },
        {
          name: "the longer alternative first",
          pattern: /(abc)\1|(ab)\2/,
          haystack: "abcabc",
          expected: [{ isMatch: true, text: "abcabc" }]
        }
      ]);
    });

    describe("a chunk ending far into the text a backreference repeats", () => {
      const pattern = /(\w+)-\1/;
      const word = "a".repeat(100);
      const haystack = `${word}-${word}`;

      it("matches as unsplit at every two-way split", () => {
        for (const chunks of everyTwoWaySplit(haystack)) {
          expect({
            chunks,
            segments: collectCanonicalSearchStrategyResults(
              new RegexSearchStrategy(pattern),
              chunks
            ).segments
          }).toEqual({
            chunks,
            segments: [{ isMatch: true, text: haystack }]
          });
        }
      });
    });

    describe("a repeat that may run out of input more than 512 characters in", () => {
      const pattern = /(.+)\1/;
      const line = "-".repeat(600);
      const haystack = `${line}\n${line}`;

      it("throws a RangeError", () => {
        expect(() =>
          collectCanonicalSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            [haystack]
          )
        ).toThrow(RangeError);
      });

      it("matches where more text follows in the same chunk, but throws where a chunk ends straight after the repeat", () => {
        const tail = "\nend";

        expect(
          collectCanonicalSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            [haystack + tail]
          ).segments
        ).toEqual([
          { isMatch: true, text: line },
          { isMatch: false, text: "\n" },
          { isMatch: true, text: line },
          { isMatch: false, text: tail }
        ]);
        expect(() =>
          collectCanonicalSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            [haystack, tail]
          )
        ).toThrow(RangeError);
      });

      it.each([
        ["a group capped at 513 characters", /(.{1,513})\1/],
        [
          "a PartialMatchRegExp with a larger longestPartial",
          new WithLongerPartials(pattern)
        ]
      ])("matches given %s", (_label, needle) => {
        expect(
          collectCanonicalSearchStrategyResults(
            new RegexSearchStrategy(needle),
            [haystack]
          ).segments
        ).toEqual([
          { isMatch: true, text: line },
          { isMatch: false, text: "\n" },
          { isMatch: true, text: line }
        ]);
      });
    });
  });
});
