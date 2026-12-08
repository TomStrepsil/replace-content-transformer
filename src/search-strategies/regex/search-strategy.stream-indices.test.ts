import { describe, it, expect } from "vitest";
import { RegexSearchStrategy } from "./search-strategy.js";
import {
  processChunkResults,
  settleResults
} from "../../../test/utilities.js";

import { matchDetailsOf, expectSameMatchesAtEverySplit } from "../../../test/search-strategies/regex-search-strategy-fixtures.js";

describe("RegexSearchStrategy", () => {
  describe("stream offset tracking", () => {
    it("should track correct indices for single chunk match", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "before OLD after", state);

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 10]
      });
    });

    it("should track correct indices across chunk boundaries", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();

      const results1 = processChunkResults(strategy, "prefix OL", state);
      const results2 = processChunkResults(strategy, "D suffix", state);
      const results = [...results1, ...results2];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 10]
      });
    });

    it("should track multiple matches with correct indices", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "a OLD b OLD c", state);

      const matches = results.filter((r) => r.isMatch);
      expect(matches).toHaveLength(2);
      expect(matches[0]).toMatchObject({
        streamIndices: [2, 5]
      });
      expect(matches[1]).toMatchObject({
        streamIndices: [8, 11]
      });
    });

    it("should track indices across multiple chunks with no matches initially", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();

      const results1 = processChunkResults(
        strategy,
        "chunk1 no matches ",
        state
      );
      const results2 = processChunkResults(strategy, "chunk2 OLD end", state);
      const results = [...results1, ...results2];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [25, 28]
      });
    });

    it("should reset offset on createState", () => {
      const strategy = new RegexSearchStrategy(/OLD/);

      const state1 = strategy.createState();
      const results1 = [
        ...processChunkResults(strategy, "OLD", state1),
        ...settleResults(strategy, state1)
      ];
      const match1 = results1.find((r) => r.isMatch);
      expect(match1?.streamIndices[0]).toBe(0);

      const state2 = strategy.createState();
      const results2 = [
        ...processChunkResults(strategy, "OLD", state2),
        ...settleResults(strategy, state2)
      ];
      const match2 = results2.find((r) => r.isMatch);
      expect(match2?.streamIndices[0]).toBe(0);
    });

    it("should track indices with capture groups", () => {
      const strategy = new RegexSearchStrategy(/{{(\w+)}}/);
      const state = strategy.createState();

      const results = [
        ...processChunkResults(strategy, "prefix {{name}} suffix", state)
      ];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 15]
      });
    });

    it("should handle indices correctly with buffered partial matches", () => {
      const strategy = new RegexSearchStrategy(/{{.+?}}/);
      const state = strategy.createState();

      const results1 = processChunkResults(strategy, "text {", state);
      const results2 = processChunkResults(strategy, "{done}} after", state);
      const results = [...results1, ...results2];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [5, 13]
      });
    });

    it("should track indices for match at stream start", () => {
      const strategy = new RegexSearchStrategy(/OLD/);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "OLD after", state);

      expect(results[0]).toMatchObject({
        isMatch: true,
        streamIndices: [0, 3]
      });
    });
  });
  describe("RegExpExecArray.indices with d flag", () => {
    it("should produce indices on matches", () => {
      const strategy = new RegexSearchStrategy(/OLD/d);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "prefix OLD suffix", state);
      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        isMatch: true,
        streamIndices: [7, 10]
      });
      expect(match!.content.indices![0]).toEqual([7, 10]);
    });

    it("should produce indices for capture groups", () => {
      const strategy = new RegexSearchStrategy(/{{(\w+)}}/d);
      const state = strategy.createState();

      const results = [
        ...processChunkResults(strategy, "prefix {{name}} suffix", state)
      ];
      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 15]
      });
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 15]);
      expect(indices[1]).toEqual([9, 13]);
    });

    it("should produce named group indices", () => {
      const strategy = new RegexSearchStrategy(/{{(?<name>\w+)}}/d);
      const state = strategy.createState();

      const results = [
        ...processChunkResults(strategy, "prefix {{foo}} suffix", state)
      ];
      const match = results.find((r) => r.isMatch);
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 14]);
      expect(indices.groups!.name).toEqual([9, 12]);
    });

    it("should adjust named group indices exactly once with a non-zero offset", () => {
      const strategy = new RegexSearchStrategy(/{{(?<name>\w+)}}/d);
      const state = strategy.createState();

      const results1 = processChunkResults(strategy, "prefix ", state);
      const results2 = processChunkResults(strategy, "{{value}} tail", state);
      const results = [...results1, ...results2];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 16]
      });
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 16]);
      expect(indices[1]).toEqual([9, 14]);
      expect(indices.groups!.name).toEqual([9, 14]);
    });

    it("should adjust indices across chunk boundaries", () => {
      const strategy = new RegexSearchStrategy(/OLD/d);
      const state = strategy.createState();

      const results1 = processChunkResults(strategy, "chunk1 no match ", state);
      const results2 = processChunkResults(strategy, "chunk2 OLD end", state);
      const results = [...results1, ...results2];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [23, 26]
      });
      expect(match!.content.indices![0]).toEqual([23, 26]);
    });

    it("should adjust indices for multiple matches", () => {
      const strategy = new RegexSearchStrategy(/OLD/d);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "a OLD b OLD c", state);

      const matches = results.filter((r) => r.isMatch);
      expect(matches).toHaveLength(2);
      expect(matches[0]!.content.indices![0]).toEqual([2, 5]);
      expect(matches[1]!.content.indices![0]).toEqual([8, 11]);
    });

    it("should adjust indices across buffered partial matches", () => {
      const strategy = new RegexSearchStrategy(/OLD/d);
      const state = strategy.createState();

      const results1 = processChunkResults(strategy, "text OL", state);
      const results2 = processChunkResults(strategy, "D end", state);
      const results = [...results1, ...results2];

      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [5, 8]
      });
      expect(match!.content.indices![0]).toEqual([5, 8]);
    });

    it("should handle optional unmatched capture group (undefined index entry)", () => {
      const strategy = new RegexSearchStrategy(/a(b)?c/d);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "prefix ac suffix", state);
      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 9]
      });
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 9]);
      expect(indices[1]).toBeUndefined();
    });

    it("should handle optional matched capture group", () => {
      const strategy = new RegexSearchStrategy(/a(b)?c/d);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "prefix abc suffix", state);
      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 10]
      });
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 10]);
      expect(indices[1]).toEqual([8, 9]);
    });

    it("should handle named optional unmatched group (undefined in indices.groups)", () => {
      const strategy = new RegexSearchStrategy(/a(?<mid>b)?c/d);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "prefix ac suffix", state);
      const match = results.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [7, 9]
      });
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 9]);
      expect(indices[1]).toBeUndefined();
      expect(indices.groups!.mid).toBeUndefined();
    });

    it("should handle named optional matched group", () => {
      const strategy = new RegexSearchStrategy(/a(?<mid>b)?c/d);
      const state = strategy.createState();

      const results = processChunkResults(strategy, "prefix abc suffix", state);
      const match = results.find((r) => r.isMatch);
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([7, 10]);
      expect(indices[1]).toEqual([8, 9]);
      expect(indices.groups!.mid).toEqual([8, 9]);
    });

    it("should handle mixed matched and unmatched optional groups", () => {
      const strategy = new RegexSearchStrategy(/(?<a>x)?y(?<b>z)?/d);
      const state = strategy.createState();

      // Only "y" matches — both optional groups unmatched
      const results1 = processChunkResults(strategy, "prefix y suffix", state);
      const match1 = results1.find((r) => r.isMatch);
      const indices1 = match1!.content.indices!;
      expect(indices1[0]).toEqual([7, 8]);
      expect(indices1[1]).toBeUndefined();
      expect(indices1[2]).toBeUndefined();
      expect(indices1.groups!.a).toBeUndefined();
      expect(indices1.groups!.b).toBeUndefined();
    });

    it("should handle optional groups with offset from prior chunks", () => {
      const strategy = new RegexSearchStrategy(/a(?<opt>b)?c/d);
      const state = strategy.createState();
      processChunkResults(strategy, "first chunk no match ", state);
      const results2 = processChunkResults(strategy, "ac end", state);
      const match = results2.find((r) => r.isMatch);
      expect(match).toMatchObject({
        streamIndices: [21, 23]
      });
      const indices = match!.content.indices!;
      expect(indices[0]).toEqual([21, 23]);
      expect(indices[1]).toBeUndefined();
      expect(indices.groups!.opt).toBeUndefined();
    });

    it("should handle alternation where one branch has more groups", () => {
      const strategy = new RegexSearchStrategy(/(?<word>\w+)|(?<num>\d+)/d);
      const state = strategy.createState();

      const results = processChunkResults(
        strategy,
        "prefix hello suffix",
        state
      );
      const match = results.find((r) => r.isMatch);
      const indices = match!.content.indices!;
      // "word" group matched, "num" group undefined
      expect(indices.groups!.word).toEqual(indices[1]);
      expect(indices.groups!.num).toBeUndefined();
    });

    it("should produce correct streamIndices when state is reused after flush", () => {
      const strategy = new RegexSearchStrategy(/hello/d);
      const state = strategy.createState();

      // Stream 1: match at position 7
      const results1 = processChunkResults(
        strategy,
        "prefix hello suffix",
        state
      );
      strategy.flush(state);
      const match1 = results1.find((r) => r.isMatch);
      expect(match1).toMatchObject({ streamIndices: [7, 12] });

      // Stream 2: reuse state after flush — indices should start from 0 again
      const results2 = processChunkResults(
        strategy,
        "prefix hello suffix",
        state
      );
      strategy.flush(state);
      const match2 = results2.find((r) => r.isMatch);
      expect(match2).toMatchObject({ streamIndices: [7, 12] });
    });

    it("should produce correct streamIndices after flush with multi-chunk streams", () => {
      const strategy = new RegexSearchStrategy(/world/);
      const state = strategy.createState();

      // Stream 1: two chunks
      processChunkResults(strategy, "hello ", state);
      const results1 = processChunkResults(strategy, "world!", state);
      strategy.flush(state);
      const match1 = results1.find((r) => r.isMatch);
      expect(match1).toMatchObject({ streamIndices: [6, 11] });

      // Stream 2: same content, reused state — should get same indices
      processChunkResults(strategy, "hello ", state);
      const results2 = processChunkResults(strategy, "world!", state);
      strategy.flush(state);
      const match2 = results2.find((r) => r.isMatch);
      expect(match2).toMatchObject({ streamIndices: [6, 11] });
    });

    it("offsets the confirmation match's indices when a lookahead pattern reports them", () => {
      expectSameMatchesAtEverySplit(/(\w+)(?= END)/d, "xx hello END yy");

      const [match] = matchDetailsOf(/(\w+)(?= END)/d, ["xx hello", " END yy"]);
      expect(match).toMatchObject({
        streamIndices: [3, 8],
        indices: [
          [3, 8],
          [3, 8]
        ]
      });
    });

    it("offsets named-group indices of a confirmation match exactly once", () => {
      expectSameMatchesAtEverySplit(/(?<word>\w+)(?= END)/d, "xx hello END yy");

      const [match] = matchDetailsOf(/(?<word>\w+)(?= END)/d, [
        "xx hello",
        " END yy"
      ]);
      expect(match).toMatchObject({
        streamIndices: [3, 8],
        indexGroups: { word: [3, 8] }
      });
    });

    it("omits indices from a confirmation match when the pattern has no d flag", () => {
      const [match] = matchDetailsOf(/(\w+)(?= END)/, ["xx hello", " END yy"]);
      expect(match.indices).toBeUndefined();
    });
  });
});
