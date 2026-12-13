import type { MatchSink } from "./types.js";
import joinText from "../join-text.js";

const SMALLEST_RELEASE_WORTH_COPYING_AWAY_FROM = 2 * 1024;
const RELEASED_PER_KEPT_WORTH_TRIMMING_A_PAUSE = 8;

const unsharedCopyOf = (text: string): string => {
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

  scan<TOwner, TState>(
    chunk: string,
    sink: MatchSink<TMatch>,
    scanner: (this: TOwner, state: TState, sink: MatchSink<TMatch>) => boolean,
    owner: TOwner,
    state: TState
  ): void {
    this.text = joinText(this.text, chunk);
    let stoppedShort = false;
    try {
      stoppedShort = scanner.call(owner, state, sink);
    } finally {
      if (!stoppedShort) {
        const released = this.reportedTo;
        const kept = this.text.slice(released);
        this.streamOffset += released;
        this.reportedTo = 0;
        const keepsReleasedAlive =
          released >= SMALLEST_RELEASE_WORTH_COPYING_AWAY_FROM && released > kept.length && kept !== "";
        this.text = keepsReleasedAlive ? unsharedCopyOf(kept) : kept;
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
    if (to >= SMALLEST_RELEASE_WORTH_COPYING_AWAY_FROM) this.trimWhilePaused(to);
    return false;
  }

  private trimWhilePaused(released: number): void {
    const keptLength = this.text.length - released;
    if (released < keptLength * RELEASED_PER_KEPT_WORTH_TRIMMING_A_PAUSE) return;
    this.text = unsharedCopyOf(this.text.slice(released));
    this.streamOffset += released;
    this.reportedTo = 0;
  }

  flush(): string {
    const held = this.text.slice(this.reportedTo);
    this.text = "";
    this.reportedTo = 0;
    return held;
  }
}
