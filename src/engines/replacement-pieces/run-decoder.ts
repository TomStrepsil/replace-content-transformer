import { BYTE_ORDER_MARK } from "../../byte-order-mark.ts";
import type { Utf8Bytes } from "../types.ts";
import { decodable, isUtf8Bytes } from "./utf8-bytes.ts";

const continueAcrossPieces = { stream: true } as const;

export function textOf(piece: unknown): string {
  return piece == null ? "" : String(piece);
}

export class ReplacementPieceDecoder {
  readonly #keepsByteOrderMark: boolean;
  #decoder: TextDecoder | undefined;
  #decoding = false;
  #runStarting = true;

  constructor({ ignoreBOM = false } = {}) {
    this.#keepsByteOrderMark = ignoreBOM;
  }

  get decoding(): boolean {
    return this.#decoding;
  }

  decode(piece: string | Utf8Bytes): string {
    if (!isUtf8Bytes(piece)) {
      const text = textOf(piece);
      return text && this.end() + text;
    }
    this.#decoding = true;
    this.#decoder ??= new TextDecoder("utf-8", { ignoreBOM: true });
    return this.#withoutLeadingByteOrderMark(this.#decoder.decode(decodable(piece), continueAcrossPieces));
  }

  end(): string {
    if (!this.#decoding) return "";
    this.#decoding = false;
    const text = this.#withoutLeadingByteOrderMark(this.#decoder!.decode());
    this.#runStarting = true;
    return text;
  }

  #withoutLeadingByteOrderMark(text: string): string {
    if (!this.#runStarting || !text) return text;
    this.#runStarting = false;
    return !this.#keepsByteOrderMark && text.startsWith(BYTE_ORDER_MARK) ? text.slice(BYTE_ORDER_MARK.length) : text;
  }
}
