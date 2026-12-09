import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import type { SlotTreeNode, IterableSlotNode } from "./slot-tree/types.ts";
import { nested } from "./nested.ts";
import {
  asyncIterable,
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../../test/utilities.ts";

import { heldSlotCounter, never, braceStrategy, stalledBeforeFirstItem, runEngine } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("abandonPendingSignal", () => {
    it("emits original match content when signal is aborted before drain reaches an in-flight slot", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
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
      ac.abort();
      gate.resolve(asyncIterable("R"));
      await engine.end();
      expect(chunks).toEqual(["M"]);
    });

    it("allows a slot already being drained to complete when signal fires mid-stream", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const ac = new AbortController();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => (async function* () {
          yield "first";
          ac.abort();
          yield "second";
          yield "third";
        })(),
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: ac.signal
      });
      await runEngine(engine, sink, ["M"]);
      expect(chunks).toEqual(["first", "second", "third"]);
    });

    it("emits original match content rather than running the nested engine when signal is aborted before drain", async () => {
      let processCount = 0;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) =>
          processCount++ === 0
            ? [{ isMatch: true, content: "M", streamIndices: [0, 1] }]
            : [{ isMatch: false, content: chunk }] });
      const ac = new AbortController();
      const gate = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        replacement: async () => {
          await gate.promise;
          return nested(asyncIterable("nested-content"));
        },
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("M");
      ac.abort();
      gate.resolve();
      await engine.end();
      expect(chunks).toEqual(["M"]);
    });

    it("does not store getOriginalContent on slot nodes when no signal is provided", async () => {
      const scheduled: SlotTreeNode[] = [];
      const spy: ConcurrencyStrategy = {
        async acquire(node) {
          scheduled.push(node);
          return () => {};
        }
      };
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("R"),
        concurrencyStrategy: spy
      });
      await runEngine(engine, sink, ["M"]);
      expect((scheduled[0] as IterableSlotNode).getOriginalContent).toBeUndefined();
    });

    it("calls matchToString to derive getOriginalContent stored on each slot node", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      strategy.matchToString.mockReturnValue("raw-M");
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
      ac.abort();
      gate.resolve(asyncIterable("R"));
      await engine.end();
      expect(strategy.matchToString).toHaveBeenCalledWith("M");
      expect(chunks).toEqual(["raw-M"]);
    });

    it("also bypasses the scan loop — does not call replacement for new matches after signal fires", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const fn = vi.fn(async () => asyncIterable("R"));
      const ac = new AbortController();
      ac.abort();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: fn,
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: ac.signal
      });
      await runEngine(engine, sink, ["M"]);
      expect(fn).not.toHaveBeenCalled();
      expect(chunks).toEqual(["M"]);
    });

    it("does not wait for replacements that never settle or never yield, and frees their permits", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [1, 2] }
      );
      const ac = new AbortController();
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(2);
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async (match) => (match === "A" ? never() : stalledBeforeFirstItem()),
        concurrencyStrategy,
        abandonPendingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("AB");
      await setImmediate();

      ac.abort();
      await engine.end();

      expect(chunks).toEqual(["A", "B"]);
      expect(held()).toBe(0);
    });

    it("runs an abandoned generator's finally once its replacement settles", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const ac = new AbortController();
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      let finallyRan = false;
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("M");
      ac.abort();
      await engine.end();

      gate.resolve(
        (async function* () {
          try {
            yield "R";
          } finally {
            finallyRan = true;
          }
        })()
      );
      await setImmediate();

      expect(finallyRan).toBe(true);
    });

    it("ignores a replacement that rejects after being abandoned", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const ac = new AbortController();
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const { sink, chunks, errors } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("M");
      ac.abort();
      await engine.end();

      gate.reject(new Error("late"));
      await setImmediate();

      expect(chunks).toEqual(["M"]);
      expect(errors).toEqual([]);
    });
  });
  describe("cancelling and abandoning several replacements", () => {
    it("cancel() cancels a ReadableStream replacement being read before aborting its signal, so a listener that closes the stream doesn't stop its cancel() being called", async () => {
      const log: string[] = [];
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (_match, { signal }) => {
          signal.addEventListener("abort", () => log.push("abort"));
          return new ReadableStream<string>({
            pull: () => never(),
            cancel: () => {
              log.push("cancel");
            }
          });
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}");
      await setImmediate();

      engine.cancel();

      expect(log).toEqual(["cancel", "abort"]);
    });

    type Trigger = (engine: { cancel(): void }, abandon: AbortController) => void;
    it.each<{ trigger: string; act: Trigger }>([
      { trigger: "cancel()", act: (engine) => engine.cancel() },
      { trigger: "abandonPendingSignal aborting", act: (_engine, abandon) => abandon.abort() }
    ])(
      "aborts the signals of pending replacements, and releases their concurrency slots, in match order on $trigger",
      async ({ act }) => {
        const aborted: number[] = [];
        const released: number[] = [];
        const abandonController = new AbortController();
        const semaphore = new SemaphoreStrategy(4);
        let acquired = 0;
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: {
            async acquire() {
              const index = acquired++;
              const release = await semaphore.acquire();
              return () => {
                released.push(index);
                release();
              };
            }
          },
          abandonPendingSignal: abandonController.signal,
          replacement: (_match, { signal, matchIndex }) => {
            signal.addEventListener("abort", () => aborted.push(matchIndex));
            return never();
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{a}}{{b}}{{c}}");
        await setImmediate();

        act(engine, abandonController);

        expect({ aborted, released }).toEqual({ aborted: [0, 1, 2], released: [0, 1, 2] });
        engine.cancel();
      }
    );

    it("cancel() leaves unaborted the signal of each replacement already read to its end, with abandonPendingSignal", async () => {
      const signals: AbortSignal[] = [];
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: new AbortController().signal,
        replacement: async (_match, { signal }) => {
          signals.push(signal);
          return asyncIterable("R");
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}{{c}}");
      await setImmediate();

      engine.cancel();

      expect(signals.map((signal) => signal.aborted)).toEqual([false, false, false]);
    });

    it("cancel() leaves unaborted the signal of a replacement that has already failed while an earlier one is pending, with abandonPendingSignal", async () => {
      const signals: AbortSignal[] = [];
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: new AbortController().signal,
        replacement: async (_match, { signal, matchIndex }) => {
          signals.push(signal);
          if (matchIndex === 1) throw new Error("failed");
          return never();
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}{{c}}");
      await setImmediate();

      engine.cancel();

      expect(signals[1].aborted).toBe(false);
    });

    it("cancel() releases each replacement's concurrency slot before aborting its signal, without abandonPendingSignal", async () => {
      const log: string[] = [];
      const semaphore = new SemaphoreStrategy(4);
      let acquired = 0;
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: {
          async acquire() {
            const index = acquired++;
            const release = await semaphore.acquire();
            return () => {
              log.push(`release ${index}`);
              release();
            };
          }
        },
        replacement: async (_match, { signal, matchIndex }) => {
          signal.addEventListener("abort", () => log.push(`abort ${matchIndex}`));
          return matchIndex === 0 ? new ReadableStream<string>({ pull: () => never() }) : never();
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}");
      await setImmediate();

      engine.cancel();

      expect([0, 1].map((index) => log.indexOf(`release ${index}`) < log.indexOf(`abort ${index}`))).toEqual([true, true]);
    });

    it("cancel() aborts a nested() replacement's signal before the signals of the replacements in its content, with abandonPendingSignal", async () => {
      const log: string[] = [];
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: new AbortController().signal,
        replacement: async (_match, { signal, depth }) => {
          signal.addEventListener("abort", () => log.push(`abort ${depth}`));
          return depth === 0
            ? nested(
                (async function* () {
                  yield "<{{q}}";
                  await never();
                })()
              )
            : never();
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}");
      await setImmediate();
      await setImmediate();

      engine.cancel();

      expect(log).toEqual(["abort 0", "abort 1"]);
    });

    it.each([
      { options: "", abandonPendingSignal: () => undefined },
      { options: ", with abandonPendingSignal", abandonPendingSignal: () => new AbortController().signal }
    ])(
      "cancel() still cancels a ReadableStream replacement being read, and aborts its signal, after a later one has failed and another has been called since$options",
      async ({ abandonPendingSignal }) => {
        const signals: AbortSignal[] = [];
        let cancelled = false;
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(2),
          abandonPendingSignal: abandonPendingSignal(),
          replacement: async (_match, { signal, matchIndex }) => {
            signals.push(signal);
            if (matchIndex === 0) {
              return new ReadableStream<string>({
                pull: () => never(),
                cancel: () => {
                  cancelled = true;
                }
              });
            }
            if (matchIndex === 1) throw new Error("failed");
            return never();
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{a}}{{b}}{{c}}");
        await setImmediate();
        expect(signals).toHaveLength(3);

        engine.cancel();
        await setImmediate();

        expect({ cancelled, aborted: signals[0].aborted }).toEqual({ cancelled: true, aborted: true });
      }
    );

    it("cancel() still cancels a ReadableStream replacement being read after an abandoned replacement has rejected", async () => {
      const abandon = new AbortController();
      let cancelled = false;
      let rejectSecond!: (error: Error) => void;
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: abandon.signal,
        replacement: async (_match, { matchIndex }) =>
          matchIndex === 0
            ? new ReadableStream<string>({
                pull: () => never(),
                cancel: () => {
                  cancelled = true;
                }
              })
            : new Promise((_resolve, reject) => {
                rejectSecond = reject;
              })
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}");
      await setImmediate();
      abandon.abort();
      rejectSecond(new Error("late"));
      await setImmediate();

      engine.cancel();
      await setImmediate();

      expect(cancelled).toBe(true);
    });
  });
});
