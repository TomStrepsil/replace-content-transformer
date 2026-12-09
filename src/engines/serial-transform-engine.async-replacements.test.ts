import { describe, it, expect, expectTypeOf, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import {
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../test/utilities.ts";

import { runEngineAsync } from "../../test/engines/serial-transform-engine-fixtures.ts";

describe("SerialTransformEngine", () => {
  describe("synchronous and asynchronous replacements", () => {
    it("returns undefined from write() and end() when every replacement is synchronous", () => {
      const { strategy } = mockSearchStrategy({
        chunk: [{ isMatch: true, content: "M", streamIndices: [0, 1] }],
        settled: [{ isMatch: true, content: "M", streamIndices: [1, 2] }]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (match) => [match.toLowerCase()]
      });
      engine.start(collectEngineSink().sink);

      expect(engine.write("M")).toBeUndefined();
      expect(engine.end()).toBeUndefined();
    });

    it("returns a Promise from write() when a replacement is asynchronous, having enqueued the output before it", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "M", streamIndices: [4, 5] }
      );
      const gate = Promise.withResolvers<string>();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);

      const written = engine.write("pre M");

      expect(written).toBeInstanceOf(Promise);
      expect(chunks).toEqual(["pre "]);
      gate.resolve("R");
      await written;
      expect(chunks).toEqual(["pre ", "R"]);
    });

    it("replaces matches in order when some replacements are synchronous and some asynchronous", async () => {
      const { strategy } = mockSearchStrategy({
        chunk: [
          { isMatch: true, content: "a", streamIndices: [0, 1] },
          { isMatch: true, content: "b", streamIndices: [1, 2] },
          { isMatch: true, content: "c", streamIndices: [2, 3] },
          { isMatch: true, content: "d", streamIndices: [3, 4] }
        ]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (match, { matchIndex }) =>
          matchIndex % 2 ? Promise.resolve(match.toUpperCase()) : match.toUpperCase()
      });

      expect((await runEngineAsync(engine, ["abcd", "abcd"])).join("")).toBe("ABCDABCD");
    });

    it("enqueues an awaited replacement on its own, then the output of the search resumed after it as one chunk", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "A", streamIndices: [4, 5] },
        { isMatch: false, content: " mid " },
        { isMatch: true, content: "S", streamIndices: [10, 11] },
        { isMatch: false, content: " post" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (match) => (match === "A" ? Promise.resolve("a") : "s")
      });

      expect(await runEngineAsync(engine, ["chunk"])).toEqual(["pre ", "a", " mid s post"]);
    });

    it("reads a value that is both iterable and async iterable as an iterable", () => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const asyncIterator = vi.fn();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => ({
          *[Symbol.iterator]() {
            yield "sync";
          },
          [Symbol.asyncIterator]: asyncIterator
        })
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);

      expect(engine.write("M")).toBeUndefined();
      expect(chunks).toEqual(["sync"]);
      expect(asyncIterator).not.toHaveBeenCalled();
    });

    it("replaces a match with the iterable a Promise resolves to", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => ["X", "Y"]
      });

      expect((await runEngineAsync(engine, ["M"])).join("")).toBe("XY");
    });

    it("rejects write() when an asynchronous replacement rejects", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          throw new Error("boom");
        }
      });
      engine.start(collectEngineSink().sink);

      await expect(engine.write("M")).rejects.toThrow("boom");
    });

    it("types write() and end() as void when the replacement can only return synchronously", () => {
      const searchStrategy = mockSearchStrategyFactory();
      const sync = new SerialTransformEngine({ searchStrategy, replacement: (m: string) => [m] });
      const fixed = new SerialTransformEngine({ searchStrategy, replacement: "R" });
      const async = new SerialTransformEngine({ searchStrategy, replacement: async (m: string) => m });

      expectTypeOf(sync.write).returns.toEqualTypeOf<void>();
      expectTypeOf(fixed.end).returns.toEqualTypeOf<void>();
      expectTypeOf(async.write).returns.toEqualTypeOf<void | Promise<void>>();
      expectTypeOf(async.end).returns.toEqualTypeOf<void | Promise<void>>();
    });

    it("types write() and end() as possibly returning a Promise when the replacement returns any", () => {
      const searchStrategy = mockSearchStrategyFactory();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const untyped = new SerialTransformEngine({ searchStrategy, replacement: (m: string): any => m });

      expectTypeOf(untyped.write).returns.toEqualTypeOf<void | Promise<void>>();
      expectTypeOf(untyped.end).returns.toEqualTypeOf<void | Promise<void>>();
    });
  });
  describe("asynchronous replacement", () => {
    it("passes non-match content to the sink", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "hello " },
        { isMatch: false, content: "world" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => "UNUSED"
      });
      expect((await runEngineAsync(engine, ["hello world"])).join("")).toBe("hello world");
    });

    it("calls the replacement function with match and context", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const fn = vi.fn().mockResolvedValue("Y");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: fn
      });
      await runEngineAsync(engine, ["X"]);
      expect(fn).toHaveBeenCalledWith("X", { matchIndex: 0, streamIndices: [0, 1], signal: expect.any(AbortSignal) });
    });

    it("increments matchIndex across chunks", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      const fn = vi.fn().mockResolvedValue("R");
      const engine = new SerialTransformEngine({ searchStrategy: strategy, replacement: fn });
      await runEngineAsync(engine, ["M", "M", "M"]);
      expect(fn).toHaveBeenCalledTimes(3);
      expect(fn).toHaveBeenNthCalledWith(1, "M", expect.objectContaining({ matchIndex: 0 }));
      expect(fn).toHaveBeenNthCalledWith(2, "M", expect.objectContaining({ matchIndex: 1 }));
      expect(fn).toHaveBeenNthCalledWith(3, "M", expect.objectContaining({ matchIndex: 2 }));
    });

    it("preserves strategy state across write() calls — partial match completes in later chunk", async () => {
      let call = 0;
      const { strategy } = mockSearchStrategy({
        chunk: () =>
          ++call === 1
            ? [{ isMatch: false, content: "text " }]
            : [
                { isMatch: true, content: "OLD", streamIndices: [5, 8] },
                { isMatch: false, content: " end" }
              ]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => "NEW"
      });
      const chunks = await runEngineAsync(engine, ["text OL", "D end"]);
      expect(chunks.join("")).toBe("text NEW end");
    });

    it("emits strategy tail on end()", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: false, content: "a" });
      strategy.flush.mockReturnValue("TAIL");
      const engine = new SerialTransformEngine({ searchStrategy: strategy, replacement: async () => "R" });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("a");
      const written = chunks.join("");
      await engine.end();
      expect(chunks.join("")).toBe(`${written}TAIL`);
    });

    it("replaces a match with the string a Promise resolves to", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "OLD", streamIndices: [4, 7] },
        { isMatch: false, content: " post" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => "NEW"
      });
      expect((await runEngineAsync(engine, ["pre OLD post"])).join("")).toBe("pre NEW post");
    });

    it("replaces all matches in a single chunk", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "-" },
        { isMatch: true, content: "B", streamIndices: [2, 3] }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async (m) => m.toLowerCase()
      });
      expect((await runEngineAsync(engine, ["A-B"])).join("")).toBe("a-b");
    });

    it("emits each item of a returned async iterable as it arrives", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => (async function* () { yield "A"; yield "B"; })()
      });
      expect(await runEngineAsync(engine, ["X"])).toEqual(["A", "B"]);
    });

    it("accepts a directly-returned AsyncIterable (not just Promise<AsyncIterable>)", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => (async function* () { yield "direct"; })()
      });
      expect(await runEngineAsync(engine, ["X"])).toEqual(["direct"]);
    });

    it("processes matches serially — next match waits for previous iterable to drain", async () => {
      const order: string[] = [];
      let call = 0;
      const { strategy } = mockSearchStrategy({
        chunk: () => {
          const index = call++;
          return [{ isMatch: true, content: `M${index}`, streamIndices: [index, index + 1] }];
        }
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async (match) => (async function* () {
          order.push(`start:${match}`);
          await Promise.resolve();
          order.push(`end:${match}`);
          yield match;
        })()
      });
      await runEngineAsync(engine, ["M0", "M1"]);
      expect(order).toEqual(["start:M0", "end:M0", "start:M1", "end:M1"]);
    });

    it("emits nothing for a match when async iterable replacement is empty", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "X", streamIndices: [4, 5] },
        { isMatch: false, content: " post" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => (async function* () {})()
      });
      expect((await runEngineAsync(engine, ["pre X post"])).join("")).toBe("pre  post");
    });

    it("handles multiple matches with different stream replacements", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "-" },
        { isMatch: true, content: "B", streamIndices: [2, 3] }
      );
      let call = 0;
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          const chunks = call++ === 0 ? ["X1", "X2"] : ["Y1", "Y2"];
          return (async function* () { yield* chunks; })();
        }
      });
      expect((await runEngineAsync(engine, ["A-B"])).join("")).toBe("X1X2-Y1Y2");
    });

    it("carries on settling after each match settled at end()", async () => {
      const { strategy } = mockSearchStrategy({
        settled: [
          { isMatch: true, content: "M", streamIndices: [0, 1] },
          { isMatch: true, content: "M", streamIndices: [1, 2] },
          { isMatch: false, content: "tail" }
        ]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => "R"
      });

      expect((await runEngineAsync(engine, ["chunk"])).join("")).toBe("RRtail");
      expect(strategy.processChunk.mock.calls.map(([haystack]) => haystack)).toEqual(["chunk"]);
      expect(strategy.settle).toHaveBeenCalledTimes(3);
    });

    it("resolves end() only after a match settled at end() has been replaced", async () => {
      const { strategy } = mockSearchStrategy({
        chunk: [{ isMatch: false, content: "a" }],
        settled: [{ isMatch: true, content: "M", streamIndices: [1, 2] }]
      });
      const gate = Promise.withResolvers<string>();
      const { sink, chunks } = collectEngineSink();
      const engine = new SerialTransformEngine({ searchStrategy: strategy, replacement: () => gate.promise });
      engine.start(sink);
      await engine.write("a");

      let ended = false;
      const endPromise = Promise.resolve(engine.end()).then(() => {
        ended = true;
      });
      await setImmediate();
      expect(ended).toBe(false);

      gate.resolve("R");
      await endPromise;
      expect(chunks).toEqual(["a", "R"]);
    });

    it("rejects end() when replacing a match settled at end() fails", async () => {
      const { strategy } = mockSearchStrategy({
        chunk: [{ isMatch: false, content: "a" }],
        settled: [{ isMatch: true, content: "M", streamIndices: [1, 2] }]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          throw new Error("flush boom");
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("a");
      await expect(engine.end()).rejects.toThrow("flush boom");
    });
  });
});
