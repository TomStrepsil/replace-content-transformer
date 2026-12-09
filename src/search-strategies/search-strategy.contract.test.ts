import { describe, it, expect } from "vitest";
import { StringAnchorSearchStrategy } from "./string-anchor/search-strategy.js";
import { BalancedPairSearchStrategy } from "./balanced-pair/search-strategy.js";
import { RegexSearchStrategy } from "./regex/search-strategy.js";
import type { BufferGuardOptions, SearchStrategy } from "./types.js";
import {
  collectPausedSearchStrategyResults,
  collectSearchStrategyResults,
  collectStoppedSearchStrategyResults,
  heldWhileDriving,
  outputWhenGuardThrows,
  outputWhenSinkThrows
} from "../../test/utilities.js";
import { chunksOf, everySplitOf, splitsOnCodePoints } from "../../test/splits.js";

type Strategy = SearchStrategy<object, unknown>;

interface StrategyUnderContract {
  strategy: string;
  stoppingEarly: [label: string, strategy: Strategy, input: string][];
  guarded: {
    create(options?: BufferGuardOptions): Strategy;
    throwingCallback: [label: string, chunks: string[], maxBufferLength: number][];
    candidateOfLength(length: number): string;
    unclosedCandidate: string;
  };
  surrogateRelease: { create(options: BufferGuardOptions): Strategy; input: string };
  sinkThrows: [label: string, strategy: Strategy, input: string][];
}

const strategiesUnderContract: StrategyUnderContract[] = [
  {
    strategy: "StringAnchorSearchStrategy",
    stoppingEarly: [
      ["with an anchor pair", new StringAnchorSearchStrategy(["{{", "}}"]), "a{{x}}b{{y}}{{z"],
      ["with a three-anchor sequence", new StringAnchorSearchStrategy(["<", "-", ">"]), "<-><a-b>c<-"],
      ["with a bordered anchor", new StringAnchorSearchStrategy(["aba"]), "xababaxaba"],
      ["with an over-long match", new StringAnchorSearchStrategy(["{{", "}}"], { maxBufferLength: 6 }), "{{abcd}}{{x}}{{y"]
    ],
    guarded: {
      create: (options) => new StringAnchorSearchStrategy(["{{", "}}"], options),
      throwingCallback: [
        ["while the match is pending", ["x{{a", "bcd"], 4],
        ["as the match completes", ["x{{abcd}}y"], 4]
      ],
      candidateOfLength: (length) => `{{${"x".repeat(length - 4)}}}`,
      unclosedCandidate: "{{"
    },
    surrogateRelease: { create: (options) => new StringAnchorSearchStrategy(["😀", "}"], options), input: "😀😀x}" },
    sinkThrows: [
      [
        "with a candidate released past the limit",
        new StringAnchorSearchStrategy(["{{", "}}"], { maxBufferLength: 6 }),
        "a {{b}}{{cdefgh {"
      ]
    ]
  },
  {
    strategy: "BalancedPairSearchStrategy",
    stoppingEarly: [
      ["with nested pairs", new BalancedPairSearchStrategy("(", ")"), "a(b(c)d)e(f)g(h"],
      ["with adjacent pairs", new BalancedPairSearchStrategy("(", ")"), "((a)b)(c)"],
      ["with multi-character delimiters", new BalancedPairSearchStrategy("{{", "}}"), "{{a{{b}}}}c{{d"],
      ["with an over-long outer pair", new BalancedPairSearchStrategy("(", ")", { maxBufferLength: 5 }), "(a(b)(c)d)(e"]
    ],
    guarded: {
      create: (options) => new BalancedPairSearchStrategy("(", ")", options),
      throwingCallback: [
        ["while the pair is open", ["x(a(b)", "cd"], 3],
        ["as the pair completes", ["x(abcd)y"], 3]
      ],
      candidateOfLength: (length) => `((${"x".repeat(length - 4)}))`,
      unclosedCandidate: "(("
    },
    surrogateRelease: { create: (options) => new BalancedPairSearchStrategy("😀", ")", options), input: "😀😀x)" },
    sinkThrows: [
      [
        "with a candidate released past the limit",
        new BalancedPairSearchStrategy("(", ")", { maxBufferLength: 5 }),
        "a (b)(cdefgh ("
      ]
    ]
  },
  {
    strategy: "RegexSearchStrategy",
    stoppingEarly: [
      ["with matches settled at chunk boundaries", new RegexSearchStrategy(/\d+/), "a1b22c333"],
      ["with a stray quote holding back the rest", new RegexSearchStrategy(/"[^"]*"|\w+/), 'x "y z'],
      ["with alternatives that could still grow", new RegexSearchStrategy(/a+b|a/), "aaab aa"],
      ["with a lookahead", new RegexSearchStrategy(/\w(?=!)/), "a! b!c"]
    ],
    guarded: {
      create: (options) => new RegexSearchStrategy(/\S+/, options),
      throwingCallback: [
        ["with pending content", ["abc", "def"], 5],
        ["with content preceding the held-back span", ["x ab", "cdef"], 5]
      ],
      candidateOfLength: (length) => `${"x".repeat(length)} `,
      unclosedCandidate: ""
    },
    surrogateRelease: { create: (options) => new RegexSearchStrategy(/😀[^}]*\}/u, options), input: "😀😀x}" },
    sinkThrows: [
      [
        "with a candidate released past the limit",
        new RegexSearchStrategy(/\{\{[^{}]*\}\}/, { maxBufferLength: 6 }),
        "a {{b}}{{cdefgh {"
      ],
      ["with no limit reached", new RegexSearchStrategy(/\{\{[^{}]*\}\}/), "a {{b}}{{cdefgh {"]
    ]
  }
];

describe.each(strategiesUnderContract)("$strategy", ({ stoppingEarly, guarded, surrogateRelease, sinkThrows }) => {
  describe("stopping early", () => {
    it.each(stoppingEarly)(
      "leaves whatever it has not reported for flush, at whichever match it stops, and carries on from there, %s",
      (_label, strategy, input) => {
        for (const chunks of everySplitOf(input)) {
          const { results, settledResults } = collectSearchStrategyResults(strategy, chunks);
          expect(
            collectPausedSearchStrategyResults(strategy, chunks),
            `${chunks.join("|")} paused at every match`
          ).toEqual([...results, ...settledResults]);
          const matches = [...results, ...settledResults].filter((result) => result.isMatch).length;
          for (let limit = 1; limit <= matches; limit++) {
            const { stopped, output } = collectStoppedSearchStrategyResults(strategy, chunks, limit);
            expect(stopped).toBe(true);
            expect(output, `${chunks.join("|")} after ${limit}`).toBe(input);
          }
        }
      }
    );
  });

  describe("a sink that throws", () => {
    it.each(sinkThrows)(
      "holds only what it has not given the sink, whichever call of the sink throws, %s",
      (_label, strategy, input) => {
        for (let throwAt = 0; ; throwAt++) {
          const { threw, output } = outputWhenSinkThrows(strategy, input, throwAt);
          expect(output, `throwing at call ${throwAt}`).toBe(input);
          if (!threw) break;
        }
      }
    );
  });

  describe("buffer guard", () => {
    it.each(guarded.throwingCallback)(
      "keeps the unconsumed input exactly once when the callback throws %s",
      (_label, chunks, maxBufferLength) => {
        expect(outputWhenGuardThrows(guarded.create, chunks, maxBufferLength)).toEqual({
          threw: true,
          output: chunks.join("")
        });
      }
    );

    it("never splits a surrogate pair when releasing a candidate", () => {
      for (const chunks of splitsOnCodePoints(surrogateRelease.input)) {
        const { results } = collectSearchStrategyResults(surrogateRelease.create({ maxBufferLength: 3 }), chunks);
        const splitsAPair = results.some(({ content }) => /[\uD800-\uDBFF]$/.test(String(content)));
        expect(splitsAPair, chunks.join("|")).toBe(false);
      }
    });

    it("defaults to a limit of 64 Ki code units", () => {
      const matchLengthsIn = (haystack: string) =>
        collectSearchStrategyResults(guarded.create(), [haystack])
          .results.filter(({ isMatch }) => isMatch)
          .map(({ content }) => guarded.create().matchToString(content).length);

      expect(matchLengthsIn(guarded.candidateOfLength(65_536))).toContain(65_536);
      expect(matchLengthsIn(guarded.candidateOfLength(65_537))).not.toContain(65_537);
    });

    it("lets output through after an unclosed candidate followed by 16 MiB, holding no more than the limit", () => {
      const { longestHeld, reportedBeforeLastChunk } = heldWhileDriving(
        guarded.create(),
        chunksOf(`${guarded.unclosedCandidate}${"x".repeat(16 * 1024 * 1024)}`, 16 * 1024)
      );

      expect(reportedBeforeLastChunk).toBe(true);
      expect(longestHeld).toBeLessThanOrEqual(65_536);
    });

    it.each([-1, Number.NaN])("rejects a maxBufferLength of %j", (maxBufferLength) => {
      expect(() => guarded.create({ maxBufferLength })).toThrow(RangeError);
    });
  });
});
