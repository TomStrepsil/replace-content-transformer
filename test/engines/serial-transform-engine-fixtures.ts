import { vi } from "vitest";
import type { TransformEngine, Utf8Bytes } from "../../src/engines/types.ts";
import type { MatchResult } from "../utilities.ts";
import { collectEngineSink } from "../utilities.ts";

export function runEngine(engine: TransformEngine, inputs: string[]): string[] {
  const { sink, chunks } = collectEngineSink();
  engine.start(sink);
  for (const input of inputs) engine.write(input);
  engine.end();
  return chunks;
}

export function outputOf(engine: TransformEngine, inputs: string[]): string {
  return runEngine(engine, inputs).join("");
}

export function closableAsyncIterable(...pieces: string[]) {
  const close = vi.fn(async () => ({ done: true as const, value: undefined }));
  let index = 0;
  const iterable: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<string>> =>
        index < pieces.length ? { done: false, value: pieces[index++] } : { done: true, value: undefined },
      return: close
    })
  };
  return { iterable, close };
}

export async function runEngineAsync(
  engine: TransformEngine,
  inputs: string[],
  { acceptsBytes = false } = {}
): Promise<(string | Utf8Bytes)[]> {
  const { sink, chunks } = collectEngineSink({ acceptsBytes });
  engine.start(sink);
  for (const input of inputs) await engine.write(input);
  await engine.end();
  return chunks;
}

export const match = (content: string, start: number): MatchResult => ({
  isMatch: true,
  content,
  streamIndices: [start, start + 1]
});
export const nonMatch = (content: string): MatchResult => ({
  isMatch: false,
  content
});

/**
 * An iterable whose iterator's `next` is a getter giving a fresh method each
 * time it is read, of which only the first yields `pieces`; the rest report
 * the iterator done.
 */
export function nextReadOnce(pieces: string[]): Iterable<string> {
  return {
    [Symbol.iterator]: () => {
      let reads = 0;
      let at = 0;
      return {
        get next() {
          const first = ++reads === 1;
          return () =>
            first && at < pieces.length ? { done: false, value: pieces[at++] } : { done: true, value: undefined };
        }
      } as Iterator<string>;
    }
  };
}
