import type { MatchSink } from "./types.js";
import joinText from "../join-text.js";

const SMALLEST_RELEASE_WORTH_COPYING_AWAY_FROM = 2 * 1024;
const RELEASED_PER_KEPT_WORTH_TRIMMING_A_PAUSE = 8;

const unsharedCopyOf = (text: string): string => {
  if (text === "") return text;
  try {
    return JSON.parse(JSON.stringify(text)) as string;
  } catch {
    return text;
  }
};

export default class HeldText<TMatch = string> {
  text = "";
  reportedTo = 0;
  streamOffset = 0;
  private pausedInPlace = false;

  scan<TOwner, TState>(
    chunk: string,
    sink: MatchSink<TMatch>,
    scanner: (this: TOwner, state: TState, sink: MatchSink<TMatch>) => void,
    owner: TOwner,
    state: TState
  ): void {
    this.text = joinText(this.text, chunk);
    this.pausedInPlace = false;
    try {
      scanner.call(owner, state, sink);
    } finally {
      if (!this.pausedInPlace) {
        const released = this.reportedTo;
        const kept = this.text.slice(released);
        const worthCopying = released >= SMALLEST_RELEASE_WORTH_COPYING_AWAY_FROM && released > kept.length;
        this.text = worthCopying ? unsharedCopyOf(kept) : kept;
        this.streamOffset += released;
        this.reportedTo = 0;
      }
    }
  }

  hold(chunk: string): void {
    this.text = joinText(this.text, chunk);
  }

  streamIndex(position: number): number {
    return this.streamOffset + position;
  }

  reportText(sink: MatchSink<TMatch>, to: number): void {
    const from = this.reportedTo;
    if (to === from) return;
    this.reportedTo = to;
    sink.reportText(this.text.slice(from, to));
  }

  reportMatch(sink: MatchSink<TMatch>, match: TMatch, from: number, to: number): boolean {
    const reported = this.reportedTo;
    if (from !== reported) {
      this.reportedTo = from;
      sink.reportText(this.text.slice(reported, from));
    }
    this.reportedTo = to;
    const offset = this.streamOffset;
    if (sink.reportMatch(match, [offset + from, offset + to])) return true;
    const unsearched = this.text.length - to;
    const worthTrimming =
      to >= SMALLEST_RELEASE_WORTH_COPYING_AWAY_FROM && to >= unsearched * RELEASED_PER_KEPT_WORTH_TRIMMING_A_PAUSE;
    this.pausedInPlace = unsearched > 0 && !worthTrimming;
    return false;
  }

  flush(): string {
    const held = this.text.slice(this.reportedTo);
    this.text = "";
    this.reportedTo = 0;
    return held;
  }
}
