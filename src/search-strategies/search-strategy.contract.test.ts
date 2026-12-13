import { describe, it, expect } from "vitest";
import { setFlagsFromString } from "node:v8";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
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
  heldWhileIdle: [label: string, strategy: Strategy, held: string, match: string][];
  reportedInFull: [label: string, strategy: Strategy, chunkOf: (length: number) => string][];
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
    ],
    heldWhileIdle: [
      ["with an open candidate", new StringAnchorSearchStrategy(["{{", "}}"]), "{{0123456789ab", "{{x}}"],
      [
        "with a partial first anchor",
        new StringAnchorSearchStrategy(["<esi:include src=", "/>"]),
        "<esi:include src",
        "<esi:include src=x/>"
      ]
    ],
    reportedInFull: [
      ["with a match at the end", new StringAnchorSearchStrategy(["{{", "}}"]), (length) => `${"x".repeat(length)}{{x}}`]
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
    ],
    heldWhileIdle: [["with an open pair", new BalancedPairSearchStrategy("{{", "}}"), "{{0123456789ab", "{{x}}"]],
    reportedInFull: [
      ["with a pair at the end", new BalancedPairSearchStrategy("{{", "}}"), (length) => `${"x".repeat(length)}{{x}}`]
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
    ],
    heldWhileIdle: [["with a pending candidate", new RegexSearchStrategy(/\{\{[^{}]*\}\}/), "{{0123456789ab", "{{0123456789ab}}"]],
    reportedInFull: [["with a zero-length match at the end", new RegexSearchStrategy(/a*/), (length) => `${"a".repeat(length)}b`]]
  }
];

const exposedGarbageCollector = (): (() => void) => {
  if (typeof Bun !== "undefined") return () => Bun.gc(true);
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
};
const collectGarbage = exposedGarbageCollector();
/** V8 keeps the last subject a RegExp matched, for the whole realm, until the next match. */
const forgetLastRegExpSubject = () => /(?:)/.exec("");
const heapUsedOnceIdle = async () => {
  await setImmediate();
  forgetLastRegExpSubject();
  collectGarbage();
  return process.memoryUsage().heapUsed;
};

describe.each(strategiesUnderContract)("$strategy", ({ stoppingEarly, guarded, surrogateRelease, sinkThrows, heldWhileIdle, reportedInFull }) => {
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

  describe("while the stream is idle", () => {
    const chunkLength = 8 * 1024 * 1024;
    /** Measured over four streams, as JavaScriptCore scans the stack conservatively, so can keep the odd chunk that no stream holds. */
    const halfOfFourChunks = 2 * chunkLength;
    const reportingSink = { reportText() {}, reportMatch: () => true };
    const pausingSink = () => ({
      pauses: 0,
      reportText() {},
      reportMatch() {
        this.pauses++;
        return false;
      }
    });
    const searchPausingAtEveryMatch = (strategy: Strategy, chunk: string, state: object) => {
      const sink = pausingSink();
      strategy.processChunk(chunk, state, sink);
      for (let resumed = 0; resumed < sink.pauses; resumed++) strategy.processChunk("", state, sink);
    };
    const heapRetainedByFourStreams = async (strategy: Strategy, search: (state: object) => void) => {
      const heapUsedBefore = await heapUsedOnceIdle();
      const states = Array.from({ length: 4 }, () => {
        const state = strategy.createState();
        search(state);
        return state;
      });
      return { retained: (await heapUsedOnceIdle()) - heapUsedBefore, states };
    };

    it.each(heldWhileIdle)(
      "keeps only what it holds, not the chunk that ended with it, %s",
      async (_label, strategy, held) => {
        const { retained, states } = await heapRetainedByFourStreams(strategy, (state) =>
          strategy.processChunk(`${"x".repeat(chunkLength)}${held}`, state, reportingSink)
        );

        expect(retained).toBeLessThan(halfOfFourChunks);
        for (const state of states) expect(strategy.flush(state)).toBe(held);
      }
    );

    it.each(reportedInFull)(
      "keeps nothing of chunks it has reported in full, however many there have been, %s",
      async (_label, strategy, chunkOf) => {
        const { retained, states } = await heapRetainedByFourStreams(strategy, (state) => {
          for (let chunk = 0; chunk < 3; chunk++) strategy.processChunk(chunkOf(chunkLength), state, reportingSink);
        });

        expect(retained).toBeLessThan(halfOfFourChunks);
        for (const state of states) expect(strategy.flush(state)).toBe("");
      }
    );

    it.each(heldWhileIdle)(
      "keeps only what it holds after pausing at every match of a chunk, %s",
      async (_label, strategy, held, match) => {
        const chunkWithAMatchEvery1000 = () =>
          `${`${"x".repeat(1000)}${match}`.repeat(Math.ceil(chunkLength / 1000))}${held}`;
        const { retained, states } = await heapRetainedByFourStreams(strategy, (state) =>
          searchPausingAtEveryMatch(strategy, chunkWithAMatchEvery1000(), state)
        );

        expect(retained).toBeLessThan(halfOfFourChunks);
        for (const state of states) expect(strategy.flush(state)).toBe(held);
      }
    );

    it.each(
      heldWhileIdle.flatMap(([label, strategy, held, match]) => [
        [`${label}, after the match`, strategy, match, held] as const,
        [`${label}, with one character after the match`, strategy, match, ""] as const
      ])
    )(
      "keeps only what is left to search while paused at a match near the end of a chunk, %s",
      async (_label, strategy, match, rest) => {
        const sink = pausingSink();
        const { retained, states } = await heapRetainedByFourStreams(strategy, (state) =>
          strategy.processChunk(`${"x".repeat(chunkLength)}${match}z${rest}`, state, sink)
        );

        expect(sink.pauses).toBe(4);
        expect(retained).toBeLessThan(halfOfFourChunks);
        for (const state of states) expect(strategy.flush(state)).toBe(`z${rest}`);
      }
    );

    it.each(heldWhileIdle)(
      "keeps nothing while paused at a match that ends a chunk sliced from a longer string, however small the chunk, %s",
      async (_label, strategy, _held, match) => {
        const { retained, states } = await heapRetainedByFourStreams(strategy, (state) => {
          const sink = pausingSink();
          strategy.processChunk(`${"x".repeat(chunkLength)}${match}`.slice(-1024), state, sink);
          if (sink.pauses === 0) strategy.settle?.(state, sink);
          expect(sink.pauses).toBe(1);
        });

        expect(retained).toBeLessThan(halfOfFourChunks);
        for (const state of states) expect(strategy.flush(state)).toBe("");
      }
    );

    it.each(heldWhileIdle)(
      "reports the same matches and stream indices after pausing near the end of a chunk as without a pause, %s",
      (_label, strategy, held, match) => {
        const chunks = [`${"x".repeat(20_000)}${match}y${match}z${held}`, `${"x".repeat(5_000)}${match}${match}z${held}`];
        const { results, settledResults } = collectSearchStrategyResults(strategy, chunks);

        expect(results.filter(({ isMatch }) => isMatch).length).toBeGreaterThanOrEqual(2);
        expect(collectPausedSearchStrategyResults(strategy, chunks)).toEqual([...results, ...settledResults]);
      }
    );

    it.each(heldWhileIdle)(
      "keeps what it holds, and throws nothing, when it can't copy it away from the chunk, %s",
      (_label, strategy, held) => {
        // As for a candidate whose JSON would be longer than a string can be.
        const stringify = vi.spyOn(JSON, "stringify").mockImplementation(() => {
          throw new RangeError("Invalid string length");
        });
        const state = strategy.createState();
        try {
          strategy.processChunk(`${"x".repeat(64 * 1024)}${held}`, state, reportingSink);
        } finally {
          stringify.mockRestore();
        }

        expect(strategy.flush(state)).toBe(held);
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
