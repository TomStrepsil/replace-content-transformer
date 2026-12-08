import type { ByteEngineSink, EngineSink, Utf8Bytes } from "../types.ts";
import { ReplacementPieceDecoder, textOf } from "./run-decoder.ts";
import { isUtf8, isUtf8Bytes, joined, wholeCharactersLength, withoutByteOrderMark } from "./utf8-bytes.ts";

const noBytes = new Uint8Array(0);
const heldBytesDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

type PieceSink = Pick<EngineSink, "enqueue" | "acceptsBytes">;
type BytePieceSink = Pick<ByteEngineSink, "enqueue" | "acceptsBytes">;

export function acceptsBytes<TSink extends PieceSink>(
  sink: TSink
): sink is TSink & BytePieceSink {
  return sink.acceptsBytes === true;
}

export interface ReplacementPieceForwarder {
  piece(piece: string | Utf8Bytes): void;
  end(original?: string): void;
}

abstract class ProducedTrackingForwarder<TBytes extends Utf8Bytes = never> implements ReplacementPieceForwarder {
  #produced = false;
  readonly #sink: { enqueue(chunk: string | TBytes): void };

  constructor(sink: { enqueue(chunk: string | TBytes): void }) {
    this.#sink = sink;
  }

  abstract piece(piece: string | Utf8Bytes): void;

  protected abstract endRun(): string;

  end(original = ""): void {
    this.enqueue(this.endRun());
    if (!this.#produced && original) this.#sink.enqueue(original);
    this.#produced = false;
  }

  protected enqueue(chunk: string | TBytes): void {
    if (chunk.length === 0) return;
    this.#produced = true;
    this.#sink.enqueue(chunk);
  }
}

class TextPieceForwarder extends ProducedTrackingForwarder {
  readonly #decoder = new ReplacementPieceDecoder();

  piece(piece: string | Utf8Bytes): void {
    this.enqueue(this.#decoder.decode(piece));
  }

  protected endRun(): string {
    return this.#decoder.end();
  }
}

class BytePieceForwarder extends ProducedTrackingForwarder<Utf8Bytes> {
  readonly #malformedRun = new ReplacementPieceDecoder({ ignoreBOM: true });
  #held: Utf8Bytes = noBytes;
  #runStarting = true;

  piece(piece: string | Utf8Bytes): void {
    if (!isUtf8Bytes(piece)) {
      const text = textOf(piece);
      if (text) this.enqueue(this.endRun() + text);
      return;
    }
    if (this.#malformedRun.decoding) {
      this.enqueue(this.#malformedRun.decode(piece));
      return;
    }
    let bytes = this.#held.byteLength === 0 ? piece : joined(this.#held, piece);
    if (this.#runStarting && wholeCharactersLength(bytes) !== 0) {
      this.#runStarting = false;
      bytes = withoutByteOrderMark(bytes);
    }
    const length = wholeCharactersLength(bytes);
    const whole = length === bytes.byteLength ? bytes : bytes.subarray(0, length);
    if (!isUtf8(whole)) {
      this.#held = noBytes;
      this.enqueue(this.#malformedRun.decode(bytes));
      return;
    }
    this.#held = length === bytes.byteLength ? noBytes : new Uint8Array(bytes.subarray(length));
    this.enqueue(whole);
  }

  protected endRun(): string {
    const text = this.#malformedRun.end() + heldBytesDecoder.decode(this.#held);
    this.#held = noBytes;
    this.#runStarting = true;
    return text;
  }
}

export function replacementPieceForwarder(sink: PieceSink): ReplacementPieceForwarder {
  return acceptsBytes(sink) ? new BytePieceForwarder(sink) : new TextPieceForwarder(sink);
}
