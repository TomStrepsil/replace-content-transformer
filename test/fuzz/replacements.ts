import { fc } from "@fast-check/vitest";
import { LookaheadTransformEngine, SemaphoreStrategy, SerialTransformEngine } from "../../src/engines/index.ts";
import { RegexSearchStrategy, StringAnchorSearchStrategy } from "../../src/search-strategies/index.ts";
import { BYTE_ORDER_MARK } from "../../src/byte-order-mark.ts";
import type { SearchStrategy } from "../../src/search-strategies/types.ts";
import type { TransformEngine } from "../../src/engines/types.ts";
import { asyncIterable, utf8 } from "../utilities.ts";
import { anchorsOver, regexPattern } from "./arbitraries.ts";
import { lazyAnchorPattern, nativeSegments } from "./references.ts";

type SearchInput = string[] | RegExp;

interface Searched {
  strategy: SearchStrategy<unknown, unknown>;
  pattern: RegExp;
}

interface Search {
  input: fc.Arbitrary<SearchInput>;
  searched(input: SearchInput): Searched;
}

const bracketed = (text: string) => `[${text}]`;

/** The string anchor and regex strategies, each with the non-streaming pattern that matches as it does. */
function searchesOver(units: readonly string[]): Record<string, Search> {
  return {
    StringAnchorSearchStrategy: {
      input: anchorsOver(units, 2),
      searched: (anchors) => ({
        strategy: new StringAnchorSearchStrategy(anchors as string[]) as SearchStrategy<unknown, unknown>,
        pattern: lazyAnchorPattern(anchors as string[])
      })
    },
    RegexSearchStrategy: {
      input: regexPattern(),
      searched: (pattern) => ({
        strategy: new RegexSearchStrategy(pattern as RegExp) as SearchStrategy<unknown, unknown>,
        pattern: pattern as RegExp
      })
    }
  };
}

/** Each engine, bracketing every match, the lookahead engine with up to two replacements at once. */
const engines: Record<string, (searched: Searched, highWaterMark: number) => TransformEngine> = {
  SerialTransformEngine: ({ strategy }) =>
    new SerialTransformEngine({
      searchStrategy: strategy,
      replacement: async (match) => bracketed(strategy.matchToString(match))
    }),
  LookaheadTransformEngine: ({ strategy }, highWaterMark) =>
    new LookaheadTransformEngine({
      searchStrategy: strategy,
      replacement: async (match) => asyncIterable(bracketed(strategy.matchToString(match))),
      concurrencyStrategy: new SemaphoreStrategy(2),
      highWaterMark
    })
};

/** Every pair of a search strategy and an engine, for `describe.each`. */
const replacingCases = ["StringAnchorSearchStrategy", "RegexSearchStrategy"].flatMap((search) =>
  Object.keys(engines).map((engine) => [search, engine])
);

/** `haystack` with every match of `pattern` bracketed, without streaming. */
function bracketedMatches(pattern: RegExp, haystack: string): string {
  return nativeSegments(pattern, haystack)
    .map(({ isMatch, text }) => (isMatch ? bracketed(text) : text))
    .join("");
}

/**
 * What a byte adapter outputs for the UTF-8 encoding of `haystack`, decoded:
 * a byte order mark at its start is kept but not searched, and a lone
 * surrogate, as a match without the `u` flag can split off, is encoded as
 * U+FFFD, as `TextEncoder` encodes it.
 */
function bracketedByteMatches(pattern: RegExp, haystack: string): string {
  const text = haystack.startsWith(BYTE_ORDER_MARK)
    ? BYTE_ORDER_MARK + bracketedMatches(pattern, haystack.slice(BYTE_ORDER_MARK.length))
    : bracketedMatches(pattern, haystack);
  return utf8TextOf([utf8(text)]);
}

/** The UTF-8 encoding of `haystack`, split at each of `cuts` within it, so a chunk may end inside a character. */
function byteChunksOf(haystack: string, cuts: number[]): Uint8Array[] {
  const bytes = utf8(haystack);
  const offsets = [0, ...cuts.filter((cut) => cut < bytes.length).sort((a, b) => a - b), bytes.length];
  return offsets.slice(1).map((end, index) => bytes.subarray(offsets[index], end));
}

const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `chunks` decoded as one UTF-8 text, keeping a byte order mark and failing on malformed bytes. */
function utf8TextOf(chunks: Uint8Array[]): string {
  return strictDecoder.decode(Uint8Array.from(chunks.flatMap((chunk) => [...chunk])));
}

export {
  bracketedByteMatches,
  bracketedMatches,
  byteChunksOf,
  engines,
  replacingCases,
  searchesOver,
  utf8TextOf,
  type SearchInput
};
