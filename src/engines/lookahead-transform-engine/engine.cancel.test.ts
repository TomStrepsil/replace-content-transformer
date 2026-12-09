import { describe, it, expect, vi } from "vitest";
import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import { nested } from "./nested.ts";
import type { Utf8Bytes } from "../types.ts";
import {
  asyncIterable,
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory,
  unhandledRejectionsDuring
} from "../../../test/utilities.ts";

import { heldSlotCounter, never, braceStrategy, stalledBeforeFirstItem, matchEveryChunk, stalledAfterFirstItem } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("cancel()", () => {
    it("write() called after cancel() returns immediately without scanning", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const fn = vi.fn(async () => asyncIterable("R"));
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: fn,
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      engine.cancel();
      await engine.write("M");
      await engine.end();
      expect(fn).not.toHaveBeenCalled();
      expect(chunks).toEqual([]);
    });

    it("enqueues nothing once cancel() ends the read of a ReadableStream replacement whose bytes so far end part-way through a character", async () => {
      const { sink, chunks } = collectEngineSink({ acceptsBytes: true });
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async () =>
          new ReadableStream<Utf8Bytes>({ start: (controller) => controller.enqueue(Uint8Array.of(0xc2)) }),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      const transformed = (async () => {
        await engine.write("{{a}}");
        await engine.end();
      })();
      await setImmediate();

      engine.cancel();
      await transformed;

      expect(chunks).toEqual([]);
    });

    it("end() after cancel() resolves without hanging", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "hello" }
      );
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable(""),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("hello");
      engine.cancel();
      await expect(engine.end()).resolves.toBeUndefined();
    });

    it("handles a replacement rejection when next() cancels synchronously", async () => {
      let engine!: LookaheadTransformEngine<object, string>;
      const replacement: AsyncIterable<string> = {
        [Symbol.asyncIterator]() {
          return {
            next() {
              engine.cancel();
              throw new Error("replacement failed during cancellation");
            },
            return() {
              return Promise.resolve({ done: true, value: undefined });
            }
          };
        }
      };
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "M",
        streamIndices: [0, 1]
      });
      const { sink } = collectEngineSink();
      engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => replacement,
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);

      const unhandled = await unhandledRejectionsDuring(async () => {
        await engine.write("M");
        await expect(engine.end()).resolves.toBeUndefined();
      });

      expect(unhandled).toEqual([]);
    });

    it("cancel() while write() is suspended on a full queue unblocks write()", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] as [number, number] },
        { isMatch: true, content: "M", streamIndices: [1, 2] as [number, number] },
        { isMatch: true, content: "M", streamIndices: [2, 3] as [number, number] }
      );
      // First replacement holds the drain loop; second and third fill/overflow buffer
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      let callCount = 0;
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => (callCount++ === 0 ? gate.promise : asyncIterable("")),
        concurrencyStrategy: new SemaphoreStrategy(4),
        highWaterMark: 1
      });
      engine.start(sink);

      // M1 → drain loop (blocked on gate), M2 → fills buffer, M3 → write() blocks
      const writePromise = engine.write("MMM");
      await setImmediate();
      expect(callCount).toBe(3);

      engine.cancel();
      gate.resolve(asyncIterable(""));

      await expect(writePromise).resolves.toBeUndefined();
      await engine.end();
    });

    it("cancel() while write() is suspended on a full queue stops scanning the rest of the chunk", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: true, content: "M", streamIndices: [2, 3] },
        { isMatch: true, content: "M", streamIndices: [3, 4] }
      );
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const fn = vi.fn(async () => (fn.mock.calls.length === 1 ? gate.promise : asyncIterable("")));
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: fn,
        concurrencyStrategy: new SemaphoreStrategy(4),
        highWaterMark: 1
      });
      engine.start(sink);

      const writePromise = engine.write("MMMM");
      await setImmediate();

      engine.cancel();
      gate.resolve(asyncIterable(""));

      await expect(writePromise).resolves.toBeUndefined();
      await engine.end();
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it("cancel() while the stop-replacing flush is suspended on a full queue does not pass the chunk through", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      strategy.flush.mockReturnValue("ABC");
      const ac = new AbortController();
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        highWaterMark: 1,
        stopReplacingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("M");
      ac.abort();

      const writePromise = engine.write("X");

      engine.cancel();
      gate.resolve(asyncIterable(""));

      await expect(writePromise).resolves.toBeUndefined();
      await engine.end();
      expect(chunks).toEqual([]);
    });

    it("cancel() while write() is suspended on a full queue releases every acquired concurrency slot", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: true, content: "M", streamIndices: [2, 3] }
      );
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      let callCount = 0;
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(4);
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => (callCount++ === 0 ? gate.promise : asyncIterable("")),
        concurrencyStrategy,
        highWaterMark: 1
      });
      engine.start(sink);

      const writePromise = engine.write("MMM");
      await setImmediate();
      expect(held()).toBe(3);

      engine.cancel();
      gate.resolve(asyncIterable(""));
      await writePromise;
      await engine.end();

      expect(held()).toBe(0);
    });

    it("cancel() discards buffered text slots — does not emit them to the sink", async () => {
      const gate = Promise.withResolvers<void>();
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: false, content: "after" }
      );
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          await gate.promise;
          return asyncIterable("R");
        },
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("Mafter");
      // "after" is buffered; the match slot is still awaiting the gate
      engine.cancel();
      gate.resolve();
      await engine.end();
      // Neither the replacement nor the buffered text should appear
      expect(chunks).toEqual([]);
    });

    it("cancel() calls iter.return() on pending iterable slots to free resources", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      let returnCalled = false;
      const gate = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          await gate.promise;
          return (async function* () {
            try {
              yield "chunk";
            } finally {
              returnCalled = true;
            }
          })();
        },
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("M");

      engine.cancel();
      gate.resolve();
      await engine.end();
      await setImmediate();

      expect(returnCalled).toBe(true);
      expect(chunks).toEqual([]);
    });

    it.each<[string, () => Promise<AsyncIterable<string>>]>([
      ["whose promise never settles", () => never()],
      ["whose first item never arrives", async () => stalledBeforeFirstItem()]
    ])("cancel() does not wait for, and frees the permit of, a replacement %s", async (_, replacement) => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy
      });
      engine.start(sink);
      await engine.write("M");
      await setImmediate();

      engine.cancel();
      await expect(engine.end()).resolves.toBeUndefined();
      expect(held()).toBe(0);
    });

    it("calls each permit's release once when cancel() lands while a ReadableStream is being read", async () => {
      const inner = new SemaphoreStrategy(2);
      let releaseCalls = 0;
      const countingReleases: ConcurrencyStrategy = {
        async acquire() {
          const release = await inner.acquire();
          return () => {
            releaseCalls++;
            release();
          };
        }
      };
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async () => new ReadableStream<string>(),
        concurrencyStrategy: countingReleases
      });
      engine.start(collectEngineSink().sink);
      await engine.write("a{{x}}b{{y}}c");
      await setImmediate();

      engine.cancel();
      await engine.end();
      await setImmediate();

      expect(releaseCalls).toBe(2);
    });

    it("cancels a ReadableStream whose replacement resolved but whose slot the drain loop had not reached when cancel() landed", async () => {
      const cancel = vi.fn();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async (match) =>
          match === "stalled" ? stalledBeforeFirstItem() : new ReadableStream<string>({ cancel }),
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      engine.start(collectEngineSink().sink);
      await engine.write("a{{stalled}}b{{unread}}c");
      await setImmediate();

      engine.cancel();
      await engine.end();
      await setImmediate();

      expect(cancel).toHaveBeenCalledOnce();
    });

    it("cancel() mid-stream stops output without waiting for the next item", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const secondItem = Promise.withResolvers<void>();
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () =>
          (async function* () {
            yield "first";
            await secondItem.promise;
            yield "second";
          })(),
        concurrencyStrategy
      });
      engine.start(sink);
      await engine.write("M");
      await setImmediate();
      expect(chunks).toEqual(["first"]);

      engine.cancel();
      await expect(engine.end()).resolves.toBeUndefined();
      expect(held()).toBe(0);
      secondItem.resolve();
      await setImmediate();
      expect(chunks).toEqual(["first"]);
    });

    it("does not start or render a queued replacement after it acquires a permit following cancel()", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] }
      );
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      let replacementCalls = 0;
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => {
          replacementCalls++;
          return new Promise(() => {});
        },
        concurrencyStrategy,
        stopReplacingSignal: new AbortController().signal,
        highWaterMark: 2
      });
      engine.start(sink);

      const writePromise = engine.write("MM");
      await setImmediate();
      expect(replacementCalls).toBe(1);

      engine.cancel();
      await writePromise;
      await engine.end();
      await setImmediate();

      expect(replacementCalls).toBe(1);
      expect(held()).toBe(0);
      expect(chunks).toEqual([]);
      expect(strategy.matchToString).not.toHaveBeenCalled();
    });

    it("retains a permit for a replacement already streaming when pending slots are abandoned", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] }
      );
      const nextGate = Promise.withResolvers<void>();
      const abandon = new AbortController();
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      let replacementCalls = 0;
      let firstStarted = false;
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          replacementCalls++;
          if (replacementCalls > 1) return asyncIterable("second");
          return (async function* () {
            firstStarted = true;
            await nextGate.promise;
            yield "first";
          })();
        },
        concurrencyStrategy,
        abandonPendingSignal: abandon.signal,
        highWaterMark: 2
      });
      engine.start(sink);

      const writePromise = engine.write("MM");
      await setImmediate();
      expect(firstStarted).toBe(true);
      expect(replacementCalls).toBe(1);

      abandon.abort();
      await setImmediate();
      expect(replacementCalls).toBe(1);
      expect(held()).toBe(1);

      nextGate.resolve();
      await writePromise;
      await engine.end();

      expect(replacementCalls).toBe(1);
      expect(held()).toBe(0);
      expect(chunks.join("")).toBe("firstM");
    });

    it("cancel() does not emit original text even when abandonPendingSignal is configured", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      strategy.matchToString.mockReturnValue("original-M");
      const ac = new AbortController();
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("M");

      // cancel() rather than ac.abort() — original text must not be emitted
      engine.cancel();
      gate.resolve(asyncIterable("R"));
      await engine.end();

      expect(chunks).toEqual([]);
    });

    it("cancel() propagates through to nested engines via the composed abandon signal", async () => {
      let processCount = 0;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) =>
          processCount++ === 0
            ? [{ isMatch: true, content: "M", streamIndices: [0, 1] }]
            : [{ isMatch: false, content: chunk }] });
      const gate = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        replacement: async () => {
          await gate.promise;
          return nested(asyncIterable("nested-content"));
        },
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("M");

      engine.cancel();
      gate.resolve();
      await engine.end();

      expect(chunks).toEqual([]);
    });

    it("cancels a nested() ReadableStream source whose read is pending when cancel() lands", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const cancel = vi.fn();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => nested(new ReadableStream<string>({ cancel })),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(collectEngineSink().sink);
      await engine.write("M");
      await setImmediate();

      engine.cancel();
      await engine.end();
      await setImmediate();

      expect(cancel).toHaveBeenCalledOnce();
    });

    it("stops pulling a nested source after cancel()", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "match",
        streamIndices: [0, 5]
      });
      let pulls = 0;
      const endless = (async function* () {
        for (;;) {
          pulls++;
          await setImmediate();
          yield "x";
        }
      })();
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async (_match, { depth }) =>
          depth === 0 ? nested(endless) : asyncIterable(""),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("outer");
      await setImmediate();

      engine.cancel();
      await engine.end();
      await setImmediate();
      const pullsAfterCancel = pulls;
      for (let i = 0; i < 5; i++) await setImmediate();

      expect(pulls).toBe(pullsAfterCancel);
    });

    it("cancel() frees the permit of a nested child replacement stalled mid-stream", async () => {
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(2);
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchEveryChunk(),
        replacement: async (_match, { depth }) =>
          depth === 0
            ? nested((async function* () {
              yield "inner";
              await never<void>();
            })())
            : stalledAfterFirstItem(),
        concurrencyStrategy
      });
      engine.start(collectEngineSink().sink);
      await engine.write("outer");
      await setImmediate();
      expect(held()).toBe(1);

      engine.cancel();
      await engine.end();

      expect(held()).toBe(0);
    });

    it("does not pull a nested source again after cancel() while a child write is pending", async () => {
      let pulls = 0;
      const source = (async function* () {
        for (;;) {
          pulls++;
          yield "x";
        }
      })();
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchEveryChunk(),
        replacement: async (_match, { depth }) => (depth === 0 ? nested(source) : never()),
        concurrencyStrategy: new SemaphoreStrategy(4),
        highWaterMark: 1
      });
      engine.start(collectEngineSink().sink);
      await engine.write("outer");
      await setImmediate();
      const pullsBeforeCancel = pulls;

      engine.cancel();
      await engine.end();
      await setImmediate();

      expect(pulls).toBe(pullsBeforeCancel);
    });

    it("does not pull a nested source again after its child engine fails during a write", async () => {
      let pulls = 0;
      const source = (async function* () {
        for (;;) {
          pulls++;
          yield "x";
        }
      })();
      const childReplacement = Promise.withResolvers<AsyncIterable<string>>();
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchEveryChunk(),
        replacement: async (_match, { depth }) =>
          depth === 0 ? nested(source) : childReplacement.promise,
        concurrencyStrategy: new SemaphoreStrategy(8),
        highWaterMark: 1
      });
      engine.start(collectEngineSink().sink);
      await engine.write("outer");
      await setImmediate();
      const pullsBeforeFailure = pulls;

      childReplacement.reject(new Error("child failed"));
      await expect(engine.end()).rejects.toThrow("child failed");
      await setImmediate();

      expect(pulls).toBe(pullsBeforeFailure);
    });

    it("cancels a child engine when reading its nested source fails", async () => {
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) =>
          chunk === "outer" || chunk === "inner"
            ? [{ isMatch: true, content: chunk, streamIndices: [0, chunk.length] }]
            : [] });
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(2);
      async function* source() {
        yield "inner";
        throw new Error("nested source failed");
      }
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async (_match, { depth }) =>
          depth === 0 ? nested(source()) : stalledBeforeFirstItem(),
        concurrencyStrategy
      });
      engine.start(sink);

      await engine.write("outer");
      await expect(engine.end()).rejects.toThrow("nested source failed");

      expect(held()).toBe(0);
    });

    it("rejects end() with a child engine failure while its nested source is still being read", async () => {
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchEveryChunk(),
        replacement: async (_match, { depth }) => {
          if (depth > 0) throw new Error("child failed");
          return nested((async function* () {
            yield "a";
            await setImmediate();
            yield "b";
          })());
        },
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      engine.start(collectEngineSink().sink);
      await engine.write("outer");

      await expect(engine.end()).rejects.toThrow("child failed");
      await setImmediate();
    });

    it("closes a nested source when the child engine fails while writing it", async () => {
      let closed = false;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) => {
          if (chunk === "outer") return [{ isMatch: true, content: "outer", streamIndices: [0, 5] }];
          throw new Error("child write failed");
        } });
      async function* source() {
        try {
          yield "nested";
          yield "unread";
        } finally {
          closed = true;
        }
      }
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async (_match, context) =>
          context.depth === 0 ? nested(source()) : asyncIterable("child"),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);

      await engine.write("outer");
      await expect(engine.end()).rejects.toThrow("child write failed");

      expect(closed).toBe(true);
    });
  });
  describe("abort listeners", () => {
    const withoutAbandonPendingSignal = [
      { options: "", stopReplacingSignal: () => undefined },
      { options: ", with stopReplacingSignal", stopReplacingSignal: () => new AbortController().signal }
    ];

    it.each(withoutAbandonPendingSignal)(
      "adds no listener per match to the replacement's signal, which is the engine's own, while replacements are pending$options",
      async ({ stopReplacingSignal }) => {
        const signals: AbortSignal[] = [];
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          stopReplacingSignal: stopReplacingSignal(),
          replacement: (_match, { signal }) => {
            signals.push(signal);
            return never();
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{a}}{{b}}{{c}}");
        await setImmediate();

        expect(signals).toHaveLength(3);
        expect(getEventListeners(signals[0], "abort")).toEqual([]);
        engine.cancel();
      }
    );

    it.each(withoutAbandonPendingSignal)(
      "adds no listener to the replacement's signal while its output is being read$options",
      async ({ stopReplacingSignal }) => {
        let signal!: AbortSignal;
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          stopReplacingSignal: stopReplacingSignal(),
          replacement: async (_match, context) => {
            signal = context.signal;
            return stalledBeforeFirstItem();
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{a}}");
        await setImmediate();

        expect(getEventListeners(signal, "abort")).toEqual([]);
        engine.cancel();
      }
    );

    it("removes its listeners from the signals it combines from those given once its replacements have been emitted, so a long-lived signal doesn't keep the engine", async () => {
      const combine = vi.spyOn(AbortSignal, "any");
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        stopReplacingSignal: new AbortController().signal,
        abandonPendingSignal: new AbortController().signal,
        replacement: async () => asyncIterable("R")
      });
      const combined = combine.mock.results.map(({ value }) => value as AbortSignal);
      combine.mockRestore();
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}");
      await engine.end();

      expect(combined.map((signal) => getEventListeners(signal, "abort"))).toEqual([[], []]);
    });

    const pendingWithBothSignals = (abandonPendingSignal: AbortSignal) => {
      const combine = vi.spyOn(AbortSignal, "any");
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(8),
        stopReplacingSignal: new AbortController().signal,
        abandonPendingSignal,
        replacement: () => never<AsyncIterable<string>>()
      });
      const combined = combine.mock.results.map(({ value }) => value as AbortSignal);
      combine.mockRestore();
      const listenerCounts = () => combined.map((signal) => getEventListeners(signal, "abort").length);
      return { engine, listenerCounts };
    };

    it("adds one listener to each signal it combines from those given while several replacements are pending, and removes them on cancel()", async () => {
      const { engine, listenerCounts } = pendingWithBothSignals(new AbortController().signal);
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}{{c}}{{d}}{{e}}");
      await setImmediate();

      expect(listenerCounts()).toEqual([1, 1]);
      engine.cancel();
      expect(listenerCounts()).toEqual([0, 0]);
    });

    it("removes its listeners from the signals it combines as soon as abandonPendingSignal aborts, with replacements still pending", async () => {
      const abandon = new AbortController();
      const { engine, listenerCounts } = pendingWithBothSignals(abandon.signal);
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}{{c}}{{d}}{{e}}");
      await setImmediate();

      abandon.abort();
      expect(listenerCounts()).toEqual([0, 0]);
      engine.cancel();
    });
  });
});
