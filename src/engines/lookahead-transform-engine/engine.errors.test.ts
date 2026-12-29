import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine, type LookaheadReplacementFn } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { nested } from "./nested.ts";
import {
  asyncIterable,
  asyncIteratorShapes,
  collectEngineSink,
  guardedLookahead,
  throwing,
  mockSearchStrategy,
  mockSearchStrategyFactory,
  unhandledRejectionsDuring,
  utf8
} from "../../../test/utilities.ts";
import { StringAnchorSearchStrategy } from "../../search-strategies/index.ts";

import { heldSlotCounter, never, braceStrategy, rejectingOnAbort, runEngine } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("error propagation", () => {
    const sinkReplacementState = { closed: false };
    const closable = (closed: () => void): AsyncIterable<string> => ({
      async *[Symbol.asyncIterator]() {
        try {
          yield "R";
        } finally {
          closed();
        }
      }
    });
    it.each([
      { kind: "ReadableStream", returning: (closed: () => void) => new ReadableStream<string>({ cancel: closed }) },
      { kind: "async iterable", returning: closable },
      { kind: "nested() source", returning: (closed: () => void) => nested(closable(closed)) }
    ])("closes the pending $kind and the queued replacement once when ready() throws", async ({ returning }) => {
      const closed = vi.fn();
      const { strategy, held } = heldSlotCounter(2);
      const { sink, errors, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: strategy,
        replacement: async (match) => returning(() => closed(match))
      });
      const failure = new Error("ready failed");
      const resume = Promise.withResolvers<void>();
      let checks = 0;
      engine.start({
        ...sink,
        ready() {
          if (++checks === 3) throw failure;
          return checks === 2 ? resume.promise : undefined;
        }
      });
      const write = engine.write("a{{x}}{{y}}");
      await setImmediate();
      resume.resolve();
      await write;
      await expect(engine.end()).rejects.toBe(failure);
      await setImmediate();
      expect(errors).toEqual([failure]);
      expect(chunks).toEqual(["a"]);
      expect(held()).toBe(0);
      expect(closed).toHaveBeenCalledTimes(2);
      expect(closed).toHaveBeenCalledWith("x");
      expect(closed).toHaveBeenCalledWith("y");
    });

    it("does not reopen an iterable to close it when ready() throws after its first piece", async () => {
      const { sink, chunks } = collectEngineSink();
      const open = vi.fn(async function* () { yield "R"; });
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(1),
        replacement: async () => ({ [Symbol.asyncIterator]: open })
      });
      engine.start({
        ...sink,
        ready() {
          if (chunks.length > 0) throw new Error("ready failed");
          return undefined;
        }
      });
      await engine.write("{{x}}");
      await expect(engine.end()).rejects.toThrow("ready failed");
      await setImmediate();
      expect(open).toHaveBeenCalledTimes(1);
    });

    it("forwards a replacement failure to sink.error and rejects end()", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "M",
        streamIndices: [0, 1]
      });
      const { sink, errors } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          throw new Error("boom");
        },
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("M");
      await expect(engine.end()).rejects.toThrow("boom");
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe("boom");
    });

    it.each<[string, { first: () => Promise<AsyncIterable<string>>; sinkThrows?: boolean }]>([
      ["the replacement rejects", { first: async () => Promise.reject(new Error("drain failed")) }],
      [
        "its iterator cannot be created",
        {
          first: async () => ({
            [Symbol.asyncIterator]() {
              throw new Error("drain failed");
            }
          })
        }
      ],
      [
        "its next() throws synchronously",
        {
          first: async () => ({
            [Symbol.asyncIterator]() {
              return {
                next() {
                  throw new Error("drain failed");
                }
              };
            }
          })
        }
      ],
      ["its body errors mid-stream", { first: async () => {
        return {
          async *[Symbol.asyncIterator]() {
            yield "partial";
            throw new Error("drain failed");
          }
        };
      } }],
      ["the sink throws", {
        first: async () => {
          const iterable: AsyncIterable<string> = {
            async *[Symbol.asyncIterator]() {
              try {
                yield "R";
              } finally {
                sinkReplacementState.closed = true;
              }
            }
          };
          return iterable;
        },
        sinkThrows: true
      }]
    ])("releases every concurrency slot when the drain fails because %s", async (_, { first, sinkThrows }) => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: true, content: "M", streamIndices: [2, 3] }
      );
      const replacement = vi
        .fn()
        .mockImplementationOnce(first)
        .mockImplementation(async () => asyncIterable("R"));
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const { sink, errors } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy
      });
      engine.start(
        sinkThrows
          ? {
              ...sink,
              enqueue: () => {
                throw new Error("drain failed");
              }
            }
          : sink
      );
      await engine.write("MMM");
      await expect(engine.end()).rejects.toThrow("drain failed");
      expect(errors).toHaveLength(1);
      await vi.waitFor(() => expect(held()).toBe(0));
      if (sinkThrows) {
        // Downstream failure closes the replacement iterator.
        expect(sinkReplacementState.closed).toBe(true);
      }
    });

    it("reads a replacement's [Symbol.asyncIterator] once, so a getter for it runs once", async () => {
      let gets = 0;
      const source = {
        get [Symbol.asyncIterator]() {
          gets++;
          return () => asyncIterable("R")[Symbol.asyncIterator]();
        }
      };
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(1),
        replacement: async () => source
      });

      await runEngine(engine, sink, ["a{{x}}b"]);

      expect({ output: chunks.join(""), gets }).toEqual({ output: "aRb", gets: 1 });
    });

    it.each(asyncIteratorShapes)(
      "cancel() lets end() resolve while a replacement whose [Symbol.asyncIterator]() $shape stalls part way through",
      async ({ of }) => {
        const { iterable } = of(["R"], { stall: true });
        const { sink, chunks } = collectEngineSink();
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          replacement: async () => iterable,
          concurrencyStrategy: new SemaphoreStrategy(1)
        });
        engine.start(sink);
        await engine.write("a{{x}}b");
        await vi.waitFor(() => expect(chunks.join("")).toBe("aR"));

        engine.cancel();

        await expect(engine.end()).resolves.toBeUndefined();
      }
    );

    it("errors on a replacement that resolves to bytes, which aren't an async iterable, rather than reading them as an iterable of numbers", async () => {
      const { sink, chunks, errors } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: (async () => utf8("XYZ")) as unknown as LookaheadReplacementFn<string>,
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(sink);
      await engine.write("a{{x}}b");

      await expect(engine.end()).rejects.toBeInstanceOf(TypeError);
      expect(errors).toHaveLength(1);
      expect(chunks.join("")).toBe("a");
    });

    it("rejects end() with the error of a nested() ReadableStream source that fails between reads, while the child engine takes its last piece", async () => {
      const failure = new Error("source failed");
      let sent = false;
      const source = new ReadableStream<string>({
        pull(controller) {
          if (sent) return;
          sent = true;
          controller.enqueue("R");
          queueMicrotask(() => controller.error(failure));
        }
      }, { highWaterMark: 0 });
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async (match) => (match === "x" ? nested(source) : asyncIterable("")),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start(collectEngineSink().sink);
      await engine.write("a{{x}}b");

      await expect(engine.end()).rejects.toBe(failure);
    });

    it("rejects end() with the sink's error, without waiting for the stream to finish cancelling, when the sink fails to take a piece of a ReadableStream", async () => {
      const sinkFailure = new Error("enqueue failed");
      const engine = new LookaheadTransformEngine({
        searchStrategy: mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] }),
        replacement: async () =>
          new ReadableStream<string>({ pull: (controller) => controller.enqueue("R"), cancel: () => never<void>() }),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start({
        enqueue: () => {
          throw sinkFailure;
        },
        error: () => {}
      });
      await engine.write("M");

      await expect(engine.end()).rejects.toBe(sinkFailure);
    });

    it("closes a replacement iterator when the sink throws", async () => {
      let closed = false;
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => (async function* () {
          try {
            yield "R";
          } finally {
            closed = true;
          }
        })(),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      engine.start({
        ...sink,
        enqueue() {
          throw new Error("sink failed");
        }
      });
      await engine.write("M");

      await expect(engine.end()).rejects.toThrow("sink failed");

      expect(closed).toBe(true);
    });

    it("keeps draining remaining slots and reports only the first error when a later slot also fails", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: true, content: "M", streamIndices: [2, 3] }
      );
      const replacement = vi
        .fn()
        .mockRejectedValueOnce(new Error("first failure"))
        .mockRejectedValueOnce(new Error("second failure"))
        .mockImplementation(async () => asyncIterable("R"));
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const { sink, errors } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy
      });
      engine.start(sink);
      await engine.write("MMM");
      await expect(engine.end()).rejects.toThrow("first failure");
      await vi.waitFor(() => expect(held()).toBe(0));
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe("first failure");
    });

    it("resolves a write() suspended on backpressure when the drain fails", async () => {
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
        replacement: async () => (callCount++ === 0 ? gate.promise : asyncIterable("R")),
        concurrencyStrategy,
        highWaterMark: 1
      });
      engine.start(sink);

      const writePromise = engine.write("MMM");
      gate.reject(new Error("drain failed"));

      await expect(writePromise).resolves.toBeUndefined();
      await expect(engine.end()).rejects.toThrow("drain failed");
      await vi.waitFor(() => expect(held()).toBe(0));
    });

    it("releases every concurrency slot when a nested engine's drain fails", async () => {
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) => [{ isMatch: true, content: chunk, streamIndices: [0, chunk.length] }] });
      let innerCalls = 0;
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const { sink, errors } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy,
        replacement: async (_match, { depth }) => {
          if (depth === 0) return nested(asyncIterable("a", "b", "c"));
          if (innerCalls++ === 0) throw new Error("drain failed");
          return asyncIterable("R");
        }
      });
      engine.start(sink);
      await engine.write("outer");
      await expect(engine.end()).rejects.toThrow("drain failed");
      expect(errors).toHaveLength(1);
      await vi.waitFor(() => expect(held()).toBe(0));
    });

    it("leaves no rejection unhandled when a later replacement rejects while an earlier one is still being read", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [1, 2] }
      );
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async (match) =>
          match === "A"
            ? (async function* () {
                yield "first";
                await setImmediate();
                await setImmediate();
              })()
            : Promise.reject(new Error("network")),
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      engine.start(collectEngineSink().sink);

      const unhandled = await unhandledRejectionsDuring(async () => {
        await engine.write("AB");
        await engine.end().catch(() => {});
      });

      expect(unhandled).toEqual([]);
    });

    it("rejects write() with what onGuardExceeded throws, and enqueues nothing from a replacement still in flight", async () => {
      const guardError = new Error("a {{ was not closed");
      const gate = Promise.withResolvers<void>();
      const engine = guardedLookahead(throwing(guardError), async (match) => {
        await gate.promise;
        return asyncIterable(match.toUpperCase());
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("a{{b}}c");

      await expect(engine.write("{{123456789")).rejects.toBe(guardError);
      gate.resolve();
      await setImmediate();

      expect(chunks.join("")).not.toContain("{{B}}");
    });

    describe.each([undefined, null, 0, "", false].map((value) => ({ value })))("failing with a falsy value ($value) within nested() content", ({ value }) => {
      it("rejects end() with what onGuardExceeded throws while the content is searched", async () => {
        const engine = guardedLookahead(throwing(value), async () => nested(asyncIterable("<{{1234567", "89>")));
        engine.start(collectEngineSink().sink);

        await engine.write("a{{o}}b");

        await expect(engine.end()).rejects.toBe(value);
      });

      it("rejects end() with what the nested() source fails with", async () => {
        const engine = new LookaheadTransformEngine({
          searchStrategy: new StringAnchorSearchStrategy(["{{", "}}"]),
          concurrencyStrategy: new SemaphoreStrategy(4),
          replacement: async () =>
            nested(
              (async function* () {
                yield "<";
                throw value;
              })()
            )
        });
        engine.start(collectEngineSink().sink);

        await engine.write("a{{o}}b");

        await expect(engine.end()).rejects.toBe(value);
      });
    });
  });
  describe("unhandled rejections", () => {
    it("leaves no rejection unhandled when a replacement fails and end() is never called, as when the adapter's stream errors first", async () => {
      const { sink, errors } = collectEngineSink();
      const unhandled = await unhandledRejectionsDuring(async () => {
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          replacement: async () => {
            throw new Error("failed");
          }
        });
        engine.start(sink);
        await engine.write("{{x}}");
        await vi.waitFor(() => expect(errors).toHaveLength(1));
      });

      expect(unhandled).toEqual([]);
    });

    it("rejects end() with the failure of a replacement that failed before end() was called", async () => {
      const failure = new Error("failed");
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async () => {
          throw failure;
        }
      });
      const { sink, errors } = collectEngineSink();
      engine.start(sink);
      await engine.write("{{x}}");
      await vi.waitFor(() => expect(errors).toHaveLength(1));

      await expect(engine.end()).rejects.toBe(failure);
    });

    it("leaves no rejection unhandled, and emits their matches verbatim, when abandonPendingSignal aborts the signals of replacements queued behind one still being emitted and they reject", async () => {
      const abandon = new AbortController();
      const finishFirst = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const unhandled = await unhandledRejectionsDuring(async () => {
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          abandonPendingSignal: abandon.signal,
          replacement: async (match, { signal }) => {
            if (match === "slow") {
              return (async function* () {
                yield "A";
                await finishFirst.promise;
              })();
            }
            return rejectingOnAbort(signal);
          }
        });
        engine.start(sink);
        await engine.write("{{slow}}{{x}}{{y}}");
        const ended = engine.end();
        await setImmediate();
        abandon.abort();
        await setImmediate();
        finishFirst.resolve();
        await ended;
      });

      expect(unhandled).toEqual([]);
      expect(chunks.join("")).toBe("A{{x}}{{y}}");
    });
  });
});
