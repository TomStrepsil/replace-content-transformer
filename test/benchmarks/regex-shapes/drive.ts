import { RegexSearchStrategy } from "../../../src/search-strategies/regex/search-strategy.ts";
import type { MatchSink } from "../../../src/search-strategies/types.ts";
import type { StreamRegexMatch } from "../../../src/search-strategies/regex/types.ts";

type Span = [number, number] | undefined;

export interface EmittedMatch {
  text: string;
  start: number;
  end: number;
  captures: (string | undefined)[];
  /** `d`-flag spans, full match first, then each group; absent without `d`. */
  indices?: Span[];
  /** `d`-flag spans of named groups; absent without named groups. */
  groupIndices?: Record<string, Span>;
}

const copySpan = (span: Span): Span => span && [span[0], span[1]];

function spansOf(
  match: Pick<StreamRegexMatch, "indices">
): Pick<EmittedMatch, "indices" | "groupIndices"> {
  const { indices } = match;
  if (!indices) return {};
  return {
    indices: indices.map(copySpan),
    ...(indices.groups && {
      groupIndices: Object.fromEntries(
        Object.entries(indices.groups).map(([name, span]) => [
          name,
          copySpan(span)
        ])
      )
    })
  };
}

export interface DriveResult {
  /** Every result's content in order, matches rendered as their raw text. */
  output: string;
  /** Matches emitted by `processChunk`, i.e. settled at a chunk boundary. */
  matches: EmittedMatch[];
  /** Matches emitted by `settle`, i.e. only settled once the stream ended. */
  settledMatches: EmittedMatch[];
  /** Longest the buffer ever grew, in characters. */
  peakBuffer: number;
  /** Every piece of output reported, text and matches alike. */
  outputChunks: number;
}

/**
 * Drive one strategy instance over `chunks`, recording what it emitted and how
 * much it had to hold to do so.
 *
 * `peakBuffer` is sampled after each chunk rather than continuously: the buffer
 * is only meaningful between chunks, since that is where deferral is decided.
 */
export function drive(
  strategy: RegexSearchStrategy,
  chunks: string[]
): DriveResult {
  const state = strategy.createState();
  const matches: EmittedMatch[] = [];
  const settledMatches: EmittedMatch[] = [];
  let output = "";
  let peakBuffer = 0;
  let outputChunks = 0;

  let into = matches;
  const sink: MatchSink<StreamRegexMatch> = {
    reportText: (content) => {
      outputChunks++;
      output += content;
    },
    reportMatch: (match, [start, end]) => {
      outputChunks++;
      const text = strategy.matchToString(match);
      into.push({
        text,
        start,
        end,
        captures: [...match],
        ...spansOf(match)
      });
      output += text;
      return true;
    }
  };

  for (const chunk of chunks) {
    strategy.processChunk(chunk, state, sink);
    if (state.held.text.length > peakBuffer) peakBuffer = state.held.text.length;
  }
  into = settledMatches;
  strategy.settle(state, sink);

  return { output, matches, settledMatches, peakBuffer, outputChunks };
}

/**
 * What a non-streaming consumer produces over the whole input — the answer the
 * streamed result has to agree with, however the input was chunked.
 *
 * Zero-length matches are excluded: the strategy skips them by design, passing
 * the position through as ordinary non-match content, so counting them here
 * would report a disagreement where the documented behaviour is agreement.
 */
export function referenceMatches(
  pattern: RegExp,
  content: string
): EmittedMatch[] {
  const flags = pattern.flags.includes("g")
    ? pattern.flags
    : `${pattern.flags}g`;
  return [...content.matchAll(new RegExp(pattern.source, flags))]
    .filter((match) => match[0].length > 0)
    .map((match) => ({
      text: match[0],
      start: match.index,
      end: match.index + match[0].length,
      captures: [...match],
      ...spansOf(match)
    }));
}

/**
 * Where the streamed matches first diverge from the non-streaming ones.
 *
 * Counting matches is not enough: a match settled too early can be *replaced*
 * rather than split — `/\d{4}-\d{2}|\d{4}/` emitting `2024` where the reference
 * has `2024-06` keeps both the count and the losslessness intact. Comparing
 * text, stream offsets and captures in order is what catches it — captures
 * because a lookahead can settle on the wrong branch without moving either end.
 * `d`-flag spans are compared too, since rebasing them to stream offsets is a
 * step of its own that the match text cannot vouch for.
 */
export function firstDivergence(
  streamed: EmittedMatch[],
  reference: EmittedMatch[]
): { at: number; streamed?: EmittedMatch; reference?: EmittedMatch } | null {
  const length = Math.max(streamed.length, reference.length);
  for (let at = 0; at < length; at++) {
    const emitted = streamed[at];
    const expected = reference[at];
    const same =
      emitted !== undefined &&
      expected !== undefined &&
      emitted.text === expected.text &&
      emitted.start === expected.start &&
      emitted.end === expected.end &&
      emitted.captures.length === expected.captures.length &&
      emitted.captures.every(
        (capture, group) => capture === expected.captures[group]
      ) &&
      JSON.stringify(emitted.indices) === JSON.stringify(expected.indices) &&
      JSON.stringify(emitted.groupIndices) ===
        JSON.stringify(expected.groupIndices);
    if (!same) return { at, streamed: emitted, reference: expected };
  }
  return null;
}
