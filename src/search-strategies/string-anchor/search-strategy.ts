import type { BufferGuardOptions, MatchSink, SearchStrategy } from "../types.js";
import HeldText from "../held-text.js";
import bufferGuard, { type BufferGuard } from "../buffer-guard.js";
import partialMatchLength from "./partial-match-length.js";
import validateNeedles from "./validate-needles.js";

declare const anchorSearchStateBrand: unique symbol;

/** Per-stream state for {@link StringAnchorSearchStrategy}, internal to it. */
export type StringAnchorSearchState = {
  readonly [anchorSearchStateBrand]?: never;
  /** Content received but not yet reported, and its position in the stream @internal */
  held: Readonly<HeldText>;
  /** Index of the current needle being matched in a multi-needle sequence @internal */
  currentNeedleIndex: number;
  /** Where in the held text the search resumes: past the anchors already found, or past a match it stopped at @internal */
  matchConsumedLength: number;
};

export const acceptMatch = Symbol("acceptMatch");

export type AcceptMatch<TState extends StringAnchorSearchState> = (
  state: TState,
  matchStart: number,
  searched: string
) => boolean;

export type AnchorOptions<
  TState extends StringAnchorSearchState = StringAnchorSearchState
> = BufferGuardOptions & { [acceptMatch]?: AcceptMatch<TState> };

/**
 * A search strategy for finding sequences of strings (anchors) that must appear
 * in order, separated by any content. For example, `['{{', 'name', '}}']`
 * matches `{{name}}` or `{{  name  }}`. A single anchor matches that string.
 *
 * Matches may span chunk boundaries. Content is only held back when the end
 * of a chunk could be the start of the first anchor, or while a match is
 * part-way through its sequence.
 *
 * A match still incomplete `maxBufferLength` code units after its first anchor
 * passes through as text up to there, and the search restarts after it. See
 * [Buffer limit](../../../docs/search-strategies.md#buffer-limit).
 *
 * Exposed publicly as `StringAnchorSearchStrategy`.
 *
 * @throws If `needles` is empty, or any needle is an empty string.
 * @throws {RangeError} If `maxBufferLength` is not a whole number of at least the
 * anchors' total length, the shortest possible match. `Infinity` is allowed;
 * `undefined` selects the default.
 */
export class StringAnchorSearchStrategy
  implements SearchStrategy<StringAnchorSearchState>
{
  private readonly needles: string[];
  private readonly guard: BufferGuard;
  private readonly acceptMatch: AcceptMatch<StringAnchorSearchState> | undefined;

  constructor(needles: string[], options?: BufferGuardOptions) {
    validateNeedles(needles);
    this.needles = [...needles];
    this.guard = bufferGuard(options, needles.join("").length);
    this.acceptMatch = (options as AnchorOptions | undefined)?.[acceptMatch];
  }

  createState(): StringAnchorSearchState {
    return { held: new HeldText(), currentNeedleIndex: 0, matchConsumedLength: 0 };
  }

  processChunk(
    haystack: string,
    state: StringAnchorSearchState,
    sink: MatchSink
  ): undefined {
    state.held.scan(haystack, sink, this.scan, this, state);
  }

  flush(state: StringAnchorSearchState): string {
    return state.held.flush();
  }

  matchToString(match: string): string {
    return match;
  }

  private rejects(
    accept: AcceptMatch<StringAnchorSearchState>,
    state: StringAnchorSearchState,
    matchStart: number,
    searchedFrom: number,
    to: number
  ): boolean {
    const { held } = state;
    return !accept(state, held.streamIndex(matchStart), held.text.slice(searchedFrom, to));
  }

  private scan(state: StringAnchorSearchState, sink: MatchSink): boolean {
    const { held } = state;
    const { text } = held;
    const length = text.length;
    let reported = 0;
    let position = state.matchConsumedLength;
    state.matchConsumedLength = 0;
    for (;;) {
      const currentNeedle = this.needles[state.currentNeedleIndex];
      let index: number;
      if (state.currentNeedleIndex === 0) {
        index = text.indexOf(currentNeedle, position);
        if (index === -1) {
          held.reportText(sink, length - partialMatchLength(text, currentNeedle, length - position));
          return false;
        }
        held.reportText(sink, index);
        reported = index;
      } else {
        const limit = reported + this.guard.maxBufferLength;
        const window = limit < length ? text.slice(0, limit) : text;
        index = window.indexOf(currentNeedle, position);
        if (index === -1) {
          if (length < limit) {
            state.matchConsumedLength = position - reported;
            return false;
          }
          state.currentNeedleIndex = 0;
          position = this.guard.release(text, reported);
          held.reportText(sink, position);
          reported = position;
          continue;
        }
      }

      const searchedFrom = position;
      position = index + currentNeedle.length;
      state.currentNeedleIndex = (state.currentNeedleIndex + 1) % this.needles.length;
      if (state.currentNeedleIndex !== 0) continue;
      if (this.acceptMatch !== undefined && this.rejects(this.acceptMatch, state, reported, searchedFrom, position)) {
        state.currentNeedleIndex = this.needles.length - 1;
        continue;
      }
      const from = reported;
      reported = position;
      if (!held.reportMatch(sink, text.slice(from, position), from, position)) {
        if (position === length) return false;
        state.matchConsumedLength = held.reportedTo;
        return true;
      }
    }
  }
}
