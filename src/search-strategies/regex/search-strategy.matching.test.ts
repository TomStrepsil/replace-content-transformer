import { describe, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import { collectSearchStrategyResults } from "../../../test/utilities.js";

import { expectSameMatchesAtEverySplit, describeChunkInvariantCases } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("complete matches", () => {
    const testCases = [
      {
        name: "handles no matches in empty haystack",
        pattern: /OLD/,
        chunks: [""],
        expected: []
      },
      {
        name: "handles no matches in non-matching haystack",
        pattern: /OLD/,
        chunks: ["something else"],
        expected: [{ isMatch: false, content: "something else" }]
      },
      {
        name: "finds pattern when haystack equals pattern",
        pattern: /OLD/,
        chunks: ["OLD"],
        expected: [{ isMatch: true, content: expect.arrayContaining(["OLD"]) }]
      },
      {
        name: "finds pattern at start of chunk",
        pattern: /OLD/,
        chunks: ["OLDtext"],
        expected: [
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: "text" }
        ]
      },
      {
        name: "finds pattern at end of chunk",
        pattern: /OLD/,
        chunks: ["textOLD"],
        expected: [
          { isMatch: false, content: "text" },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) }
        ]
      },
      {
        name: "finds pattern in middle of chunk",
        pattern: /OLD/,
        chunks: ["Hello OLD world"],
        expected: [
          { isMatch: false, content: "Hello " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " world" }
        ]
      },
      {
        name: "finds each occurrence when pattern appears multiple times",
        pattern: /OLD/,
        chunks: ["Replace OLD and OLD content"],
        expected: [
          { isMatch: false, content: "Replace " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " and " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " content" }
        ]
      },
      {
        name: "finds consecutive occurrences",
        pattern: /OLD/,
        chunks: ["OLDOLD"],
        expected: [
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) }
        ]
      },
      {
        name: "handles single character pattern",
        pattern: /X/,
        chunks: ["test X test"],
        expected: [
          { isMatch: false, content: "test " },
          { isMatch: true, content: expect.arrayContaining(["X"]) },
          { isMatch: false, content: " test" }
        ]
      },
      {
        name: "handles long multi-character pattern, with whitespace",
        pattern: /THE COMPLEX PATTERN/,
        chunks: ["Find THE COMPLEX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMPLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with wildcards in the middle",
        pattern: /THE .* PATTERN/,
        chunks: ["Find THE COMPLEX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMPLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with alternation",
        pattern: /(FIRST|SECOND) PATTERN/,
        chunks: ["Find FIRST PATTERN and SECOND PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          { isMatch: true, content: expect.arrayContaining(["FIRST PATTERN"]) },
          { isMatch: false, content: " and " },
          {
            isMatch: true,
            content: expect.arrayContaining(["SECOND PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles multiple patterns with wildcards in the middle, using non-greedy matching",
        pattern: /THE .*? PATTERN/,
        chunks: ["Find THE FIRST PATTERN here and THE SECOND PATTERN there"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE FIRST PATTERN"])
          },
          { isMatch: false, content: " here and " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE SECOND PATTERN"])
          },
          { isMatch: false, content: " there" }
        ]
      },
      {
        name: "handles patterns with character ranges",
        pattern: /[A-Z]+/,
        chunks: ["find PATTERN here"],
        expected: [
          { isMatch: false, content: "find " },
          { isMatch: true, content: expect.arrayContaining(["PATTERN"]) },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with character ranges and quantifiers",
        pattern: /THE [A-Z]{3}PLEX PATTERN/,
        chunks: ["Find THE COMPLEX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMPLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles wildcards at the start",
        pattern: /.+?PLEX PATTERN/,
        chunks: ["Find THE COMPLEX PATTERN here"],
        expected: [
          {
            isMatch: true,
            content: expect.arrayContaining(["Find THE COMPLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles wildcards at the end",
        pattern: /COMPLEX PATTERN.+/,
        chunks: ["Find THE COMPLEX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find THE " },
          {
            isMatch: true,
            content: expect.arrayContaining(["COMPLEX PATTERN here"])
          }
        ]
      },
      {
        name: "handles case-insensitive patterns",
        pattern: /THE COMPLEX PATTERN/i,
        chunks: ["Find The cOmPlEx PATtern here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["The cOmPlEx PATtern"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns that wildcard over newlines",
        pattern: /THE .+ PATTERN/s,
        chunks: ["Find THE COMP\nLEX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMP\nLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with positive lookahead",
        pattern: /THE COMPLEX PATTERN(?= here)/,
        chunks: ["Find THE COMPLEX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMPLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with positive lookahead (inverse scenario)",
        pattern: /THE COMPLEX PATTERN(?= here)/,
        chunks: ["Find THE COMPLEX PATTERN not here"],
        expected: [
          { isMatch: false, content: "Find THE COMPLEX PATTERN not here" }
        ]
      },
      {
        name: "handles patterns with escaped characters",
        pattern: /THE \.COMPLEX \?PATTERN\*/,
        chunks: ["Find THE .COMPLEX ?PATTERN* here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE .COMPLEX ?PATTERN*"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with Unicode characters and emojis",
        pattern: /(こんにちは|👋)/,
        chunks: ["Say こんにちは to everyone 👋"],
        expected: [
          { isMatch: false, content: "Say " },
          { isMatch: true, content: expect.arrayContaining(["こんにちは"]) },
          { isMatch: false, content: " to everyone " },
          { isMatch: true, content: expect.arrayContaining(["👋"]) }
        ]
      },
      {
        name: "handles patterns with astral characters matching as a single character, via the unicode flag",
        pattern: /./u,
        chunks: ["\ud83d\ude04"], // "😄"
        expected: [{ isMatch: true, content: expect.arrayContaining(["😄"]) }]
      },
      {
        name: "handles patterns with unicode character class escapes",
        pattern: /\p{Script=Hiragana}+/u,
        chunks: ["Say こんにちは to everyone"],
        expected: [
          { isMatch: false, content: "Say " },
          { isMatch: true, content: expect.arrayContaining(["こんにちは"]) },
          { isMatch: false, content: " to everyone" }
        ]
      },
      {
        name: "handles patterns with unicodeSet character classes",
        pattern: /[\p{Script=Hiragana}]+/v,
        chunks: ["Say こんにちは to everyone"],
        expected: [
          { isMatch: false, content: "Say " },
          { isMatch: true, content: expect.arrayContaining(["こんにちは"]) },
          { isMatch: false, content: " to everyone" }
        ]
      },
      {
        name: "handles patterns with unicodeSet character classes (inverse scenario)",
        pattern: /[\p{Script=Hiragana}]+/v,
        chunks: ["Say konnichiwa to everyone"],
        expected: [{ isMatch: false, content: "Say konnichiwa to everyone" }]
      },
      {
        name: "handles patterns with unicodeSet character classes with intersections",
        pattern: /[\p{Script=Hiragana}&&\p{Alphabetic}]+/v,
        chunks: ["Say こんにちは to everyone"],
        expected: [
          { isMatch: false, content: "Say " },
          { isMatch: true, content: expect.arrayContaining(["こんにちは"]) },
          { isMatch: false, content: " to everyone" }
        ]
      },
      {
        name: "handles patterns with complement unicodeSet character classes with intersections",
        pattern: /[\P{Script=Hiragana}&&\P{Alphabetic}]+/v,
        chunks: ["Say こんにちは123 to everyone"],
        expected: [
          { isMatch: false, content: "Say" },
          { isMatch: true, content: expect.arrayContaining([" "]) },
          { isMatch: false, content: "こんにちは" },
          { isMatch: true, content: expect.arrayContaining(["123 "]) },
          { isMatch: false, content: "to" },
          { isMatch: true, content: expect.arrayContaining([" "]) },
          { isMatch: false, content: "everyone" }
        ]
      },
      {
        name: "handles patterns with unicodeSet union character classes",
        pattern: /[\p{Script=Hiragana}\p{Alphabetic}]+/v,
        chunks: ["Say こんにちは to everyone"],
        expected: [
          { isMatch: true, content: expect.arrayContaining(["Say"]) },
          { isMatch: false, content: " " },
          { isMatch: true, content: expect.arrayContaining(["こんにちは"]) },
          { isMatch: false, content: " " },
          { isMatch: true, content: expect.arrayContaining(["to"]) },
          { isMatch: false, content: " " },
          { isMatch: true, content: expect.arrayContaining(["everyone"]) }
        ]
      },
      {
        name: "handles patterns with unicodeSet union character classes, negated",
        pattern: /[^\p{Script=Hiragana}\p{Alphabetic}]+/v,
        chunks: ["Say こんにちは to everyone"],
        expected: [
          { isMatch: false, content: "Say" },
          { isMatch: true, content: expect.arrayContaining([" "]) },
          { isMatch: false, content: "こんにちは" },
          { isMatch: true, content: expect.arrayContaining([" "]) },
          { isMatch: false, content: "to" },
          { isMatch: true, content: expect.arrayContaining([" "]) },
          { isMatch: false, content: "everyone" }
        ]
      },
      {
        name: "handles patterns with unicodeSet character classes with subtraction",
        pattern: /[\p{Script=Hiragana}--[ちは]]+/v,
        chunks: ["Say こんにちは to everyone"],
        expected: [
          { isMatch: false, content: "Say " },
          { isMatch: true, content: expect.arrayContaining(["こんに"]) },
          { isMatch: false, content: "ちは to everyone" }
        ]
      },
      {
        name: "handles patterns with capturing groups, returning them with the content (plus the whole match at index 0, to match RegExpExecArray interface)",
        pattern: /(THE)( PATTERN)/,
        chunks: ["Find THE PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.objectContaining({
              [0]: "THE PATTERN",
              [1]: "THE",
              [2]: " PATTERN"
            })
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with non-capturing groups",
        pattern: /(THE)(?: PATTERN)/,
        chunks: ["Find THE PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.objectContaining({
              [0]: "THE PATTERN",
              [1]: "THE"
            })
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with named capturing groups",
        pattern: /(?<first>THE)(?<second> PATTERN)/,
        chunks: ["Find THE PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.objectContaining({
              groups: { first: "THE", second: " PATTERN" }
            })
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns with both named and unnamed capturing groups",
        pattern: /(THE)(?<second> PATTERN)/,
        chunks: ["Find THE PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.objectContaining({
              [0]: "THE PATTERN",
              [1]: "THE",
              groups: { second: " PATTERN" }
            })
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles the d flag, mapping capture-group indices onto the stream",
        pattern: /(?<first>THE) (PATTERN)/d,
        chunks: ["Find THE PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.objectContaining({
              indices: expect.objectContaining({
                [0]: [5, 16],
                [1]: [5, 8],
                [2]: [9, 16],
                groups: { first: [5, 8] }
              })
            })
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "literal token",
        pattern: /PLACEHOLDER/,
        chunks: ["a PLACEHOLDER b"],
        expected: [
          { isMatch: false, content: "a " },
          { isMatch: true, content: expect.arrayContaining(["PLACEHOLDER"]) },
          { isMatch: false, content: " b" }
        ]
      },
      {
        name: "delimited token with capture",
        pattern: /\{\{(\w+)\}\}/,
        chunks: ["hi {{name}} and {{other}}!"],
        expected: [
          { isMatch: false, content: "hi " },
          {
            isMatch: true,
            content: expect.arrayContaining(["{{name}}", "name"])
          },
          { isMatch: false, content: " and " },
          {
            isMatch: true,
            content: expect.arrayContaining(["{{other}}", "other"])
          },
          { isMatch: false, content: "!" }
        ]
      },
      {
        name: "character class between anchoring literals",
        pattern: /foo[A-Z]+bar/,
        chunks: ["a fooABCbar b fooZbar c"],
        expected: [
          { isMatch: false, content: "a " },
          { isMatch: true, content: expect.arrayContaining(["fooABCbar"]) },
          { isMatch: false, content: " b " },
          { isMatch: true, content: expect.arrayContaining(["fooZbar"]) },
          { isMatch: false, content: " c" }
        ]
      },
      {
        name: "pattern split across three chunks",
        pattern: /PATTERN/,
        chunks: ["Find PAT", "TER", "N here"],
        expected: [
          { isMatch: false, content: "Find " },
          { isMatch: true, content: expect.arrayContaining(["PATTERN"]) },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "incomplete pattern at end of first chunk, complete in second",
        pattern: /OLD/,
        chunks: ["text O", "LD more"],
        expected: [
          { isMatch: false, content: "text " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) },
          { isMatch: false, content: " more" }
        ]
      },
      {
        name: "false start - partial match fails, then completes in next chunk",
        pattern: /OLD/,
        chunks: ["OL OL", "D"],
        expected: [
          { isMatch: false, content: "OL " },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) }
        ]
      },
      {
        name: "overlapping pattern across chunks",
        pattern: /OLD/,
        chunks: ["OLOL", "D"],
        expected: [
          { isMatch: false, content: "OL" },
          { isMatch: true, content: expect.arrayContaining(["OLD"]) }
        ]
      },
      {
        name: "wild-carded patterns across chunks",
        pattern: /THE .+? PATTERN/,
        chunks: ["Find TH", "E COMPL", "EX ", "PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMPLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      },
      {
        name: "handles patterns that wildcard over newlines, across chunks",
        pattern: /THE .+? PATTERN/s,
        chunks: ["Find THE CO", "MP\nL", "EX PATTERN here"],
        expected: [
          { isMatch: false, content: "Find " },
          {
            isMatch: true,
            content: expect.arrayContaining(["THE COMP\nLEX PATTERN"])
          },
          { isMatch: false, content: " here" }
        ]
      }
    ];

    testCases.forEach(({ name, pattern, chunks, expected }) => {
      describe(name, () => {
        test("matches", () => {
          const { results, settledResults } = collectSearchStrategyResults(
            new RegexSearchStrategy(pattern),
            chunks
          );
          results.push(...settledResults);

          expect(results).toMatchObject(expected);
        });

        test("matches the same at every two-way, three-way and per-character split", () => {
          expectSameMatchesAtEverySplit(pattern, chunks.join(""));
        });
      });
    });
  });
  describe("no match found", () => {
    const testCases = [
      {
        name: "returns content when pattern not found",
        pattern: /OLD/,
        chunks: ["Hello beautiful world"],
        expected: [{ isMatch: false, content: "Hello beautiful world" }]
      },
      {
        name: "returns empty for empty haystack",
        pattern: /OLD/,
        chunks: [""],
        expected: []
      },
      {
        name: "case sensitive - lowercase pattern vs uppercase haystack",
        pattern: /old/,
        chunks: ["OLD"],
        expected: [{ isMatch: false, content: "OLD" }]
      },
      {
        name: "case sensitive - uppercase pattern vs lowercase haystack",
        pattern: /OLD/,
        chunks: ["old"],
        expected: [{ isMatch: false, content: "old" }]
      }
    ];

    testCases.forEach(({ name, pattern, chunks, expected }) => {
      test(name, () => {
        const { results, settledResults } = collectSearchStrategyResults(
          new RegexSearchStrategy(pattern),
          chunks
        );
        results.push(...settledResults);

        expect(results).toMatchObject(expected);
      });
    });
  });
  describe("alternation", () => {
    describeChunkInvariantCases([
      {
        name: "a higher-priority backreference alternative running out behind a native match",
        pattern: /(a)\1b|a/,
        haystack: "aab",
        expected: [{ isMatch: true, text: "aab" }]
      },
      {
        name: "the same, after leading content",
        pattern: /(a)\1b|a/,
        haystack: "xaab",
        expected: [
          { isMatch: false, text: "x" },
          { isMatch: true, text: "aab" }
        ]
      },
      {
        name: "distinct alternation branches",
        pattern: /cat|dog/,
        haystack: "a cat and a dog",
        expected: [
          { isMatch: false, text: "a " },
          { isMatch: true, text: "cat" },
          { isMatch: false, text: " and a " },
          { isMatch: true, text: "dog" }
        ]
      },
      {
        name: "alternation where one branch prefixes another",
        pattern: /<a>|<abc>/,
        haystack: "x<a>y<abc>z",
        expected: [
          { isMatch: false, text: "x" },
          { isMatch: true, text: "<a>" },
          { isMatch: false, text: "y" },
          { isMatch: true, text: "<abc>" },
          { isMatch: false, text: "z" }
        ]
      },
      {
        name: "shortest branch matching inside the longer branch",
        pattern: /abc|b/,
        haystack: "abc",
        expected: [{ isMatch: true, text: "abc" }]
      },
      {
        // The mirror of the case above: having buffered `ab` on the chance that
        // `abc` completes, the strategy must release it and take the `b` match
        // once `X` rules the longer branch out.
        name: "longer branch ruled out, shorter branch still matched",
        pattern: /abc|b/,
        haystack: "abX",
        expected: [
          { isMatch: false, text: "a" },
          { isMatch: true, text: "b" },
          { isMatch: false, text: "X" }
        ]
      },
      {
        name: "template token whose own closing delimiter is a rival branch",
        pattern: /\{\{[^{}]*\}\}|\}/,
        haystack: "a {{b}} c }",
        expected: [
          { isMatch: false, text: "a " },
          { isMatch: true, text: "{{b}}" },
          { isMatch: false, text: " c " },
          { isMatch: true, text: "}" }
        ]
      },
      {
        name: "tag pair whose own closing tag is a rival branch",
        pattern: /<b>[^<]*<\/b>|<\/b>/,
        haystack: "p <b>q</b> r",
        expected: [
          { isMatch: false, text: "p " },
          { isMatch: true, text: "<b>q</b>" },
          { isMatch: false, text: " r" }
        ]
      },
      {
        name: "alternation branch matching inside a longer branch",
        pattern: /foo.?bar|o/,
        haystack: "x fooXbar y o z",
        expected: [
          { isMatch: false, text: "x " },
          { isMatch: true, text: "fooXbar" },
          { isMatch: false, text: " y " },
          { isMatch: true, text: "o" },
          { isMatch: false, text: " z" }
        ]
      },
      {
        name: "quoted string containing the rival alternation branch",
        pattern: /"[^"]*"|\}/,
        haystack: `a "b}c" d } e`,
        expected: [
          { isMatch: false, text: "a " },
          { isMatch: true, text: `"b}c"` },
          { isMatch: false, text: " d " },
          { isMatch: true, text: "}" },
          { isMatch: false, text: " e" }
        ]
      },
      {
        // Both branches start at the same index and the shorter one ends well
        // short of the chunk edge; only a partial match reaching
        // end-of-haystack reveals that `2024-` is still viable.
        name: "higher-priority alternation branch still viable past the accepted match",
        pattern: /\d{4}-\d{2}|\d{4}/,
        haystack: "born 2024-06 ok",
        expected: [
          { isMatch: false, text: "born " },
          { isMatch: true, text: "2024-06" },
          { isMatch: false, text: " ok" }
        ]
      },
      {
        name: "one branch anchored by a literal, the other eagerly quantified",
        pattern: /a\d+z|\d+/,
        haystack: "x a12z y 34 z",
        expected: [
          { isMatch: false, text: "x " },
          { isMatch: true, text: "a12z" },
          { isMatch: false, text: " y " },
          { isMatch: true, text: "34" },
          { isMatch: false, text: " z" }
        ]
      }
    ]);
  });
  describe("quantifiers", () => {
    describeChunkInvariantCases([
      {
        name: "quantified group whose tail is also the pattern's terminator",
        pattern: /(ab)*b/,
        haystack: "abb",
        expected: [{ isMatch: true, text: "abb" }]
      },
      {
        name: "eager quantifier satisfied at the boundary",
        pattern: /[A-Z]+/,
        haystack: "please MATCH this",
        expected: [
          { isMatch: false, text: "please " },
          { isMatch: true, text: "MATCH" },
          { isMatch: false, text: " this" }
        ]
      },
      {
        name: "trailing unbounded quantifier truncated by the boundary",
        pattern: /foo.+/,
        haystack: "foo bar",
        expected: [{ isMatch: true, text: "foo bar" }]
      },
      {
        // `\w?` can consume the very `b` that terminates the pattern, so
        // ending in a literal does not pin down where the match ends.
        name: "optional atom able to consume the pattern's own terminator",
        pattern: /x?\w?b/,
        haystack: "<}bba<x<",
        expected: [
          { isMatch: false, text: "<}" },
          { isMatch: true, text: "bb" },
          { isMatch: false, text: "a<x<" }
        ]
      }
    ]);
  });
  describe("lookahead", () => {
    describeChunkInvariantCases([
      {
        name: "lookahead that only the rest of the stream can rule out",
        pattern: /a(?=bc)/,
        haystack: "abX",
        expected: [{ isMatch: false, text: "abX" }]
      },
      {
        name: "lookahead that fails between two matches",
        pattern: /foo(?=bar)/,
        haystack: "foobarfoobazfoobar",
        expected: [
          { isMatch: true, text: "foo" },
          { isMatch: false, text: "barfoobaz" },
          { isMatch: true, text: "foo" },
          { isMatch: false, text: "bar" }
        ]
      },
      {
        name: "quantifier whose extent is decided by a lookahead",
        pattern: /a+(?=bc)/,
        haystack: "aaabc aab aaabc",
        expected: [
          { isMatch: true, text: "aaa" },
          { isMatch: false, text: "bc aab " },
          { isMatch: true, text: "aaa" },
          { isMatch: false, text: "bc" }
        ]
      },
      {
        name: "capture followed by a lookahead with a near-miss",
        pattern: /(\w+)(?= END)/,
        haystack: "alpha END beta ENDX gamma END",
        expected: [
          { isMatch: true, text: "alpha" },
          { isMatch: false, text: " END " },
          { isMatch: true, text: "beta" },
          { isMatch: false, text: " ENDX " },
          { isMatch: true, text: "gamma" },
          { isMatch: false, text: " END" }
        ]
      },
      {
        name: "lookahead nested inside a lookahead",
        pattern: /a(?=b(?=c))/,
        haystack: "abc abd",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "bc abd" }
        ]
      },
      {
        name: "lookahead read in an earlier iteration, ruled out by input that does arrive",
        pattern: /(?:a(?=bcd)|b)+/,
        haystack: "abcx",
        expected: [
          { isMatch: false, text: "a" },
          { isMatch: true, text: "b" },
          { isMatch: false, text: "cx" }
        ]
      }
    ]);
  });
  describe("captures under a lookahead the partial regex can satisfy by truncation", () => {
    // The partial regex may take an alternation branch the original would not,
    // because a truncated lookahead is satisfied by end-of-haystack. The branch
    // is zero-width, so the candidate ends short of the haystack and looks
    // settled; confirming only its extent would let that branch's captures
    // through, and a replacement would see capture data a non-streaming `exec`
    // never produces.
    describeChunkInvariantCases([
      {
        name: "only the losing branch captures",
        pattern: /a(?=bc)|(a)/,
        haystack: "ab",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "b" }
        ]
      },
      {
        name: "each branch captures into a different group",
        pattern: /(a)(?=bc)|(a)/,
        haystack: "ab",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "b" }
        ]
      },
      {
        name: "the lookahead is satisfied by input that does arrive",
        pattern: /a(?=bc)|(a)/,
        haystack: "abc",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "bc" }
        ]
      },
      {
        name: "the lookahead is ruled out by input that does arrive",
        pattern: /a(?=bc)|(a)/,
        haystack: "abz",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "bz" }
        ]
      },
      {
        name: "the truncated branch wins mid-stream but loses at the end",
        pattern: /foo(?=bar)|(foo.)/,
        haystack: "xfoob",
        expected: [
          { isMatch: false, text: "x" },
          { isMatch: true, text: "foob" }
        ]
      },
      {
        name: "a zero-length branch the truncated lookahead makes viable",
        pattern: /(?=ab)|aX/,
        haystack: "aX",
        expected: [{ isMatch: true, text: "aX" }]
      },
      {
        name: "a capture inside the lookahead that more input would extend",
        pattern: /a(?=(b+))/,
        haystack: "abbX",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "bbX" }
        ]
      },
      {
        name: "a capture inside a lookahead whose branch settles only with more input",
        pattern: /a(?=(?:b(?:x|(c))d|b))/,
        haystack: "abcd",
        expected: [
          { isMatch: true, text: "a" },
          { isMatch: false, text: "bcd" }
        ]
      },
      {
        name: "a zero-length match ahead of a real one in the settled buffer",
        pattern: /(?=(a).+Z)|(?=a)|b/,
        haystack: "aXb",
        expected: [
          { isMatch: false, text: "aX" },
          { isMatch: true, text: "b" }
        ]
      },
      {
        name: "a lookahead read in an earlier iteration that leaves a later group empty",
        pattern: /(?:a(?=bcd)|b)*(a?b)?/,
        haystack: "abcd",
        expected: [
          { isMatch: true, text: "ab" },
          { isMatch: false, text: "cd" }
        ]
      }
    ]);
  });
});
