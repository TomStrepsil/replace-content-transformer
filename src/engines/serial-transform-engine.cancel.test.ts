import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { Readable } from "node:stream";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import type { Utf8Bytes } from "./types.ts";
import {
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory,
  textOfPieces,
  unhandledRejectionsDuring,
  utf8
} from "../../test/utilities.ts";

import { closableAsyncIterable, runEngineAsync } from "../../test/engines/serial-transform-engine-fixtures.ts";

describe("SerialTransformEngine", () => {
  describe("cancel", () => {
    const replacementKinds = [
      { kind: "synchronous", returning: (value: string) => value },
      { kind: "asynchronous", returning: (value: string) => Promise.resolve(value) }
    ];

    it.each(replacementKinds)("stops processing after cancel() is called ($kind replacement)", async ({ returning }) => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const fn = vi.fn(() => returning("R"));
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: fn
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.cancel();
      await engine.write("M");
      await engine.end();
      expect(chunks).toEqual([]);
      expect(fn).not.toHaveBeenCalled();
      expect(strategy.processChunk).not.toHaveBeenCalled();
    });

    it.each(replacementKinds)("discards a replacement whose own call cancelled the engine ($kind replacement)", async ({ returning }) => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] },
        { isMatch: false, content: "after" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => {
          engine.cancel();
          return returning("R");
        }
      });

      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("input");
      await engine.end();

      expect(chunks).toEqual([]);
    });

    it.each(replacementKinds)("calls no further replacement once a replacement's own call cancels the engine ($kind replacement)", async ({ returning }) => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: false, content: "between" },
        { isMatch: true, content: "M", streamIndices: [8, 9] }
      );
      const replacement = vi.fn(() => {
        engine.cancel();
        return returning("R");
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement
      });

      engine.start(collectEngineSink().sink);
      await engine.write("input");
      await engine.end();

      expect(replacement).toHaveBeenCalledOnce();
    });

    it.each(replacementKinds)("searches no further once a replacement's own call cancels the engine ($kind replacement)", async ({ returning }) => {
      const laterScanWork = vi.fn(() => {
        throw new Error("scanned after cancel()");
      });
      const { strategy } = mockSearchStrategy({
        chunk: [{ isMatch: true, content: "M", streamIndices: [0, 1] }, laterScanWork, { isMatch: false, content: "after" }]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => {
          engine.cancel();
          return returning("R");
        }
      });

      engine.start(collectEngineSink().sink);
      await engine.write("input");
      await engine.end();

      expect(laterScanWork).not.toHaveBeenCalled();
    });

    it("searches no further once a callback from the strategy, such as onGuardExceeded, cancels the engine", async () => {
      const laterScanWork = vi.fn(() => {
        throw new Error("scanned after cancel()");
      });
      const replacement = vi.fn(() => "R");
      const engine: SerialTransformEngine<unknown> = new SerialTransformEngine({
        searchStrategy: mockSearchStrategy({
          chunk: [
            { isMatch: false, content: "a" },
            () => engine.cancel(),
            { isMatch: false, content: "b" },
            laterScanWork,
            { isMatch: true, content: "M", streamIndices: [2, 3] }
          ]
        }).strategy,
        replacement
      });

      engine.start(collectEngineSink().sink);
      await engine.write("input");
      await engine.end();

      expect(laterScanWork).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
    });

    it.each([
      { iterable: "returned", returning: (pieces: Iterable<string>) => pieces },
      { iterable: "a Promise resolves to", returning: (pieces: Iterable<string>) => Promise.resolve(pieces) }
    ])("stops reading an iterable $iterable once cancel() lands between its pieces", async ({ returning }) => {
      const readAfterCancel = vi.fn();
      const strategy = mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () =>
          returning(
            (function* () {
              yield "one";
              engine.cancel();
              yield "two";
              readAfterCancel();
              yield "three";
            })()
          )
      });

      engine.start(collectEngineSink().sink);
      await engine.write("input");

      expect(readAfterCancel).not.toHaveBeenCalled();
    });

    it.each([
      {
        replacement: "an async iterable",
        acceptsBytes: false,
        returning: (readAfterCancel: () => void) =>
          (async function* () {
            yield "one";
            readAfterCancel();
            yield "two";
          })()
      },
      {
        replacement: "an iterable a Promise resolves to, for a sink that accepts bytes",
        acceptsBytes: true,
        returning: async (readAfterCancel: () => void) =>
          (function* () {
            yield utf8("one");
            readAfterCancel();
            yield utf8("two");
          })()
      }
    ])("reads no further from $replacement once the sink cancels on receiving a piece of it", async ({ acceptsBytes, returning }) => {
      const readAfterCancel = vi.fn();
      const strategy = mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => returning(readAfterCancel)
      });
      const chunks: (string | Utf8Bytes)[] = [];
      engine.start({
        enqueue: (chunk: string | Utf8Bytes) => {
          chunks.push(chunk);
          engine.cancel();
        },
        error: () => {},
        acceptsBytes
      });

      await engine.write("input");

      expect(readAfterCancel).not.toHaveBeenCalled();
      expect(textOfPieces(chunks)).toBe("one");
    });

    it("stops before the next result when cancel() lands while draining", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "between" },
        { isMatch: true, content: "B", streamIndices: [8, 9] },
        { isMatch: false, content: "after" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (match) =>
          match === "A" ? Promise.resolve("R") : new Promise<string>(() => {})
      });

      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk: string) => {
          chunks.push(chunk);
          if (chunk === "between") engine.cancel();
        },
        error: () => {}
      });

      await expect(engine.write("input")).resolves.toBeUndefined();
      expect(chunks).toEqual(["R", "between"]);
    });

    it("stops without awaiting a replacement when the sink cancels on receiving the text before its match", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => new Promise<string>(() => {})
      });

      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk: string) => {
          chunks.push(chunk);
          engine.cancel();
        },
        error: () => {}
      });

      await expect(engine.write("input")).resolves.toBeUndefined();
      expect(chunks).toEqual(["before"]);
    });

    it("leaves no rejection unhandled from a replacement it stopped awaiting", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const gate = Promise.withResolvers<string>();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise
      });
      engine.start({ enqueue: () => engine.cancel(), error: () => {} });

      const unhandled = await unhandledRejectionsDuring(async () => {
        await engine.write("input");
        gate.reject(new Error("late"));
      });

      expect(unhandled).toEqual([]);
    });

    it.each([
      { iterable: "returned", returning: (pieces: Iterable<string>) => pieces },
      { iterable: "a Promise resolves to", returning: (pieces: Iterable<string>) => Promise.resolve(pieces) }
    ])("doesn't advance an iterable $iterable by a replacement whose own call cancelled the engine", async ({ returning }) => {
      const advanced = vi.fn();
      const strategy = mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => {
          engine.cancel();
          return returning(
            (function* () {
              advanced();
              yield "R";
            })()
          );
        }
      });

      engine.start(collectEngineSink().sink);
      await engine.write("input");

      expect(advanced).not.toHaveBeenCalled();
    });

    it.each([
      {
        settles: "rejects",
        settle: (engine: SerialTransformEngine<unknown>, gate: PromiseWithResolvers<string>) => gate.reject(new Error("failed"))
      },
      {
        settles: "resolves after cancel()",
        settle: (engine: SerialTransformEngine<unknown>, gate: PromiseWithResolvers<string>) => {
          engine.cancel();
          gate.resolve("R");
        }
      }
    ])("calls then() once on a thenable replacement that $settles", async ({ settle }) => {
      const gate = Promise.withResolvers<string>();
      const thenCalled = vi.fn();
      const thenable: PromiseLike<string> = {
        // oxlint-disable-next-line unicorn/no-thenable -- a thenable replacement is what this tests
        then: (onFulfilled, onRejected) => {
          thenCalled();
          return gate.promise.then(onFulfilled, onRejected);
        }
      };
      const engine: SerialTransformEngine<unknown> = new SerialTransformEngine({
        searchStrategy: mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] }),
        replacement: () => thenable
      });
      engine.start(collectEngineSink().sink);

      const written = Promise.resolve(engine.write("input")).catch(() => {});
      settle(engine, gate);
      await written;
      await setImmediate();

      expect(thenCalled).toHaveBeenCalledOnce();
    });

    it("leaves no rejection unhandled from a replacement whose match follows text the sink throws on", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => Promise.reject(new Error("replacement failed"))
      });
      engine.start({
        enqueue: () => {
          throw new Error("sink failed");
        },
        error: () => {}
      });

      const unhandled = await unhandledRejectionsDuring(async () => {
        await Promise.resolve(engine.write("input")).catch(() => {});
      });

      expect(unhandled).toEqual([]);
    });

    it("closes an async iterable returned for a match that follows text the sink throws on", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const { iterable, close } = closableAsyncIterable("R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => iterable
      });
      engine.start({
        enqueue: () => {
          throw new Error("sink failed");
        },
        error: () => {}
      });

      await Promise.resolve(engine.write("input")).catch(() => {});
      await setImmediate();

      expect(close).toHaveBeenCalledOnce();
    });

    it("closes, without emitting from, an async iterable that a pending replacement resolves to after cancel() lands", async () => {
      const strategy = mockSearchStrategyFactory<string>({
        isMatch: true,
        content: "M",
        streamIndices: [0, 1]
      });
      const { iterable, close } = closableAsyncIterable("R");
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise
      });

      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("input");
      engine.cancel();
      gate.resolve(iterable);
      await written;
      await setImmediate();

      expect(close).toHaveBeenCalledOnce();
      expect(chunks).toEqual([]);
    });

    it.each([
      { how: "returned", returning: (iterable: AsyncIterable<string>) => iterable },
      { how: "a Promise resolves to", returning: (iterable: AsyncIterable<string>) => Promise.resolve(iterable) }
    ])("closes an async iterable $how once the sink cancels on receiving the text before its match", async ({ returning }) => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const { iterable, close } = closableAsyncIterable("R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => returning(iterable)
      });
      engine.start({ enqueue: () => engine.cancel(), error: () => {} });

      await engine.write("input");
      await setImmediate();

      expect(close).toHaveBeenCalledOnce();
    });

    it.each([
      { how: "returned", returning: (stream: ReadableStream<string>) => stream },
      { how: "a Promise resolves to", returning: (stream: ReadableStream<string>) => Promise.resolve(stream) }
    ])("cancels a ReadableStream $how that never yields once the sink cancels on receiving the text before its match", async ({ returning }) => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const cancel = vi.fn();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => returning(new ReadableStream<string>({ cancel }))
      });
      engine.start({ enqueue: () => engine.cancel(), error: () => {} });

      await engine.write("input");
      await setImmediate();

      expect(cancel).toHaveBeenCalledOnce();
    });

    it("cancels a ReadableStream replacement whose piece the sink fails to take", async () => {
      const strategy = mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const cancel = vi.fn();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () =>
          new ReadableStream<string>({ pull: (controller) => controller.enqueue("R"), cancel })
      });
      const sinkFailure = new Error("enqueue failed");
      engine.start({
        enqueue: () => {
          throw sinkFailure;
        },
        error: () => {}
      });

      await Promise.resolve(engine.write("input")).catch(() => {});

      expect(cancel).toHaveBeenCalledOnce();
    });

    it("rejects with the sink's error, without waiting for the stream to finish cancelling, when the sink fails to take a piece of a ReadableStream", async () => {
      const strategy = mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () =>
          new ReadableStream<string>({
            pull: (controller) => controller.enqueue("R"),
            cancel: () => new Promise<void>(() => {})
          })
      });
      const sinkFailure = new Error("enqueue failed");
      engine.start({
        enqueue: () => {
          throw sinkFailure;
        },
        error: () => {}
      });

      await expect(engine.write("input")).rejects.toBe(sinkFailure);
    });

    it("reads a ReadableStream that a replacement returns again, after reading it to its end, as empty", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "between" },
        { isMatch: true, content: "B", streamIndices: [8, 9] }
      );
      const finished = new ReadableStream<string>({
        start(controller) {
          controller.enqueue("R");
          controller.close();
        }
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => finished
      });

      const output = (await runEngineAsync(engine, ["input"])).join("");

      expect(output).toBe("Rbetween");
    });

    it("destroys a Node Readable it no longer reads once the sink cancels on receiving the text before its match", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: false, content: "before" },
        { isMatch: true, content: "M", streamIndices: [6, 7] }
      );
      const readable = Readable.from(["R"]);
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => readable
      });
      engine.start({ enqueue: () => engine.cancel(), error: () => {} });

      await engine.write("input");
      await setImmediate();

      expect(readable.destroyed).toBe(true);
    });

    it("closes an async iterable returned for a later match once the sink cancels on receiving the text before it", async () => {
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "between" },
        { isMatch: true, content: "B", streamIndices: [8, 9] }
      );
      const { iterable, close } = closableAsyncIterable("R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (match) => (match === "A" ? Promise.resolve("R") : iterable)
      });
      engine.start({
        enqueue: (chunk) => {
          if (chunk === "between") engine.cancel();
        },
        error: () => {}
      });

      await engine.write("input");
      await setImmediate();

      expect(close).toHaveBeenCalledOnce();
    });

    it("closes an async iterable it stops reading part-way once the sink cancels on receiving a piece of it", async () => {
      const strategy = mockSearchStrategyFactory<string>({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const { iterable, close } = closableAsyncIterable("one", "two");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => iterable
      });
      engine.start({ enqueue: () => engine.cancel(), error: () => {} });

      await engine.write("input");

      expect(close).toHaveBeenCalledOnce();
    });

    it("stops mid-iterable when cancel() lands between yielded replacement chunks", async () => {
      const strategy = mockSearchStrategyFactory<string>({
        isMatch: true,
        content: "M",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async function* () {
          yield "one";
          engine.cancel();
          yield "two";
        }
      });

      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("input");

      expect(chunks).toEqual(["one"]);
    });
  });
});
