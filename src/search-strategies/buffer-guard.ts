import type { BufferGuardOptions } from "./types.js";
import codeUnitsInCodePointAt from "./code-units-in-code-point-at.js";
import { validateWholeNumberAtLeast } from "../number-validation.js";

export const DEFAULT_MAX_BUFFER_LENGTH = 65_536;

export type BufferGuard = {
  maxBufferLength: number;
  release(haystack: string, start: number): number;
};

export default function bufferGuard(
  { maxBufferLength = DEFAULT_MAX_BUFFER_LENGTH, onGuardExceeded }: BufferGuardOptions = {},
  shortestMatchLength = 0
): BufferGuard {
  validateWholeNumberAtLeast("maxBufferLength", maxBufferLength, shortestMatchLength);
  const releasedLength = Math.max(maxBufferLength, 1);
  return {
    maxBufferLength,
    release(haystack, start) {
      onGuardExceeded?.();
      const lastReleased = start + releasedLength - 1;
      return lastReleased + codeUnitsInCodePointAt(haystack, lastReleased);
    }
  };
}
