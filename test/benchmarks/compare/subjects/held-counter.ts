import type { WorkCounts } from "./types.ts";

/**
 * Tracks the input held back during a counting run: what has gone in, less
 * what has come out, less what replacements changed in length.
 */
export class HeldCounter {
  #input = 0;
  #output = 0;
  #replacedLengthChange = 0;
  #text = "";
  #decoder = new TextDecoder();
  outputChunks = 0;
  peakHeld = 0;

  wrote(units: number): void {
    this.#input += units;
  }

  emitted(chunk: string | Uint8Array): void {
    this.#output += chunk.length;
    this.#text += typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
    this.outputChunks++;
  }

  replaced(matchLength: number, replacementLength: number): void {
    this.#replacedLengthChange += replacementLength - matchLength;
  }

  settled(): void {
    this.peakHeld = Math.max(this.peakHeld, this.#input - this.#output + this.#replacedLengthChange);
  }

  output(): string {
    return this.#text + this.#decoder.decode();
  }

  counts(): WorkCounts {
    return { outputChunks: this.outputChunks, peakHeld: this.peakHeld };
  }
}
