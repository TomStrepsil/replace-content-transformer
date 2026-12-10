import type { MatchSink } from "./types.js";
import joinText from "../join-text.js";

export default class HeldText<TMatch = string> {
  text = "";
  reportedTo = 0;
  streamOffset = 0;

  scan<TOwner, TState>(
    chunk: string,
    sink: MatchSink<TMatch>,
    scanner: (this: TOwner, state: TState, sink: MatchSink<TMatch>) => void,
    owner: TOwner,
    state: TState
  ): void {
    this.text = joinText(this.text, chunk);
    try {
      scanner.call(owner, state, sink);
    } finally {
      this.streamOffset += this.reportedTo;
      this.text = this.text.slice(this.reportedTo);
      this.reportedTo = 0;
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
    return sink.reportMatch(match, [offset + from, offset + to]);
  }

  flush(): string {
    const held = this.text;
    this.text = "";
    this.streamOffset = 0;
    return held;
  }
}
