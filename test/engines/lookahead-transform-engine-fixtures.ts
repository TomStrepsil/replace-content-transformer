import { LookaheadTransformEngine } from "../../src/engines/lookahead-transform-engine/engine.ts";
import { SemaphoreStrategy } from "../../src/engines/lookahead-transform-engine/concurrency-strategy/semaphore-strategy.ts";
import type { ConcurrencyStrategy } from "../../src/engines/lookahead-transform-engine/concurrency-strategy/types.ts";
import type { EngineSink } from "../../src/engines/types.ts";
import type { MatchResult } from "../utilities.ts";
import { mockSearchStrategy } from "../utilities.ts";

export function heldSlotCounter(concurrency: number) {
  const inner = new SemaphoreStrategy(concurrency);
  let held = 0;
  const strategy: ConcurrencyStrategy = {
    async acquire() {
      const release = await inner.acquire();
      held++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        held--;
        release();
      };
    }
  };
  return { strategy, held: () => held };
}

export function never<T>(): Promise<T> {
  return new Promise(() => {});
}

export function grantingOnly(count: number): ConcurrencyStrategy {
  let remaining = count;
  return {
    acquire: () => (remaining-- > 0 ? Promise.resolve(() => {}) : never())
  };
}

export function braceStrategy() {
  const { strategy } = mockSearchStrategy({
    chunk: (chunk: string) => {
      const steps: MatchResult[] = [];
      const re = /\{\{(\w+)\}\}/g;
      let last = 0;
      let found: RegExpExecArray | null;
      while ((found = re.exec(chunk)) !== null) {
        if (found.index > last) steps.push({ isMatch: false, content: chunk.slice(last, found.index) });
        steps.push({ isMatch: true, content: found[1], streamIndices: [found.index, re.lastIndex] });
        last = re.lastIndex;
      }
      if (last < chunk.length) steps.push({ isMatch: false, content: chunk.slice(last) });
      return steps;
    }
  });
  strategy.matchToString.mockImplementation((match: string) => `{{${match}}}`);
  return strategy;
}

export function rejectingOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export function stalledBeforeFirstItem(): AsyncIterable<string> {
  return (async function* () {
    await never<void>();
    yield "R";
  })();
}

export function matchEveryChunk() {
  return mockSearchStrategy({
    chunk: (chunk: string) => [{ isMatch: true, content: chunk, streamIndices: [0, chunk.length] }]
  }).strategy;
}

export async function* stalledAfterFirstItem(): AsyncGenerator<string> {
  yield "child";
  await never<void>();
}

export async function runEngine(
  engine: LookaheadTransformEngine<object, string>,
  sink: EngineSink,
  inputs: string[]
): Promise<void> {
  engine.start(sink);
  for (const input of inputs) await engine.write(input);
  await engine.end();
}
