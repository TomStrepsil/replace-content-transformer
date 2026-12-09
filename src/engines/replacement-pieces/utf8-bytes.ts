import { BYTE_ORDER_MARK } from "../../byte-order-mark.ts";
import type { Utf8Bytes } from "../types.ts";

const byteOrderMark = new TextEncoder().encode(BYTE_ORDER_MARK);
const lastAsciiByte = 0x7f;
const firstLeadByte = 0xc0;
const firstLeadOfThreeBytes = 0xe0;
const firstLeadOfFourBytes = 0xf0;
const longestIncompleteCharacter = 3;

export function isUtf8Bytes(value: unknown): value is Utf8Bytes {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && (value as Utf8Bytes)[Symbol.toStringTag] === "Uint8Array")
  );
}

export function decodable(bytes: Utf8Bytes): Utf8Bytes {
  const { buffer } = bytes;
  return buffer[Symbol.toStringTag] === "ArrayBuffer" && !(buffer as ArrayBuffer).resizable
    ? bytes
    : new Uint8Array(bytes);
}

type Utf8Check = (bytes: Utf8Bytes) => boolean;
type BuiltinModules = { getBuiltinModule?(id: string): { isUtf8?: Utf8Check } | undefined };

const nativeIsUtf8 = (globalThis as { process?: BuiltinModules }).process?.getBuiltinModule?.(
  "node:buffer"
)?.isUtf8;
const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export const isUtf8: Utf8Check =
  nativeIsUtf8 ??
  ((bytes) => {
    try {
      strictDecoder.decode(decodable(bytes));
      return true;
    } catch {
      return false;
    }
  });

export function withoutByteOrderMark(bytes: Utf8Bytes): Utf8Bytes {
  return bytes[0] === byteOrderMark[0] && bytes[1] === byteOrderMark[1] && bytes[2] === byteOrderMark[2]
    ? bytes.subarray(byteOrderMark.length)
    : bytes;
}

export function joined(first: Utf8Bytes, second: Utf8Bytes): Utf8Bytes {
  const bytes = new Uint8Array(first.byteLength + second.byteLength);
  bytes.set(first);
  bytes.set(second, first.byteLength);
  return bytes;
}

function characterLength(leadByte: number): number {
  if (leadByte >= firstLeadOfFourBytes) return 4;
  return leadByte >= firstLeadOfThreeBytes ? 3 : 2;
}

export function wholeCharactersLength(bytes: Utf8Bytes): number {
  const { length } = bytes;
  const earliest = Math.max(0, length - longestIncompleteCharacter);
  for (let index = length - 1; index >= earliest; index--) {
    const byte = bytes[index];
    if (byte <= lastAsciiByte) return length;
    if (byte >= firstLeadByte) return index + characterLength(byte) > length ? index : length;
  }
  return length;
}
