import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { nested } from "./nested.ts";
import {
  abortingOnFirstCall,
  asyncIterable,
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../../test/utilities.ts";
import { StringAnchorSearchStrategy } from "../../search-strategies/index.ts";

import { heldSlotCounter, grantingOnly, braceStrategy, runEngine } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("stopReplacingSignal", () => {

    it("flushes buffered search-strategy tail in-order before the first passthrough chunk", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: false, content: "a" });
      strategy.flush.mockReturnValueOnce("BUF").mockReturnValue("");
      const ac = new AbortController();
      ac.abort();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("R"),
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("X");
      await engine.write("Y");
      await engine.end();
      expect(chunks).toEqual(["BUF", "X", "Y"]);
    });

    it("enqueues the flushed text before the first passthrough chunk while the queue is full", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: true, content: "M", streamIndices: [0, 1] });
      strategy.flush.mockReturnValueOnce("BUF").mockReturnValue("");
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const ac = new AbortController();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal,
        highWaterMark: 1
      });
      engine.start(sink);
      await engine.write("M");
      ac.abort();

      const writePromise = engine.write("X");
      gate.resolve(asyncIterable("R"));
      await writePromise;
      await engine.end();
      expect(chunks).toEqual(["R", "BUF", "X"]);
    });

    it("emits what the strategy holds once, before the first passthrough chunk, when the signal is pre-aborted", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: false, content: "" });
      strategy.flush.mockReturnValueOnce("BUF").mockReturnValue("");
      const ac = new AbortController();
      ac.abort();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("R"),
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("X");
      await engine.write("Y");
      await engine.end();
      expect(chunks).toEqual(["BUF", "X", "Y"]);
    });

    it("emits a match scheduled before a mid-chunk abort verbatim when its replacement had not been called", async () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [
          { isMatch: true, content: "A", streamIndices: [0, 1] },
          () => ac.abort(),
          { isMatch: true, content: "B", streamIndices: [1, 2] }
        ]
      });
      const fn = vi.fn(async () => asyncIterable("R"));
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        replacement: fn,
        concurrencyStrategy: grantingOnly(0),
        stopReplacingSignal: ac.signal
      });
      await runEngine(engine, sink, ["AB"]);
      expect(chunks).toEqual(["A", "B"]);
      expect(fn).not.toHaveBeenCalled();
    });

    it("lets a replacement called before the signal aborts run to completion", async () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [
          { isMatch: true, content: "A", streamIndices: [0, 1] },
          { isMatch: true, content: "B", streamIndices: [1, 2] }
        ]
      });
      const replacement = abortingOnFirstCall(ac, async () => asyncIterable("R"));
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(2),
        stopReplacingSignal: ac.signal
      });
      await runEngine(engine, sink, ["AB"]);
      expect(chunks).toEqual(["R", "B"]);
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("uses matchToString to convert mid-chunk match text when emitting verbatim", async () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [() => ac.abort(), { isMatch: true, content: "M", streamIndices: [0, 1] }]
      });
      strategy.matchToString.mockReturnValue("raw-M");
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("R"),
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal
      });
      await runEngine(engine, sink, ["M"]);
      expect(strategy.matchToString).toHaveBeenCalledWith("M");
      expect(chunks).toEqual(["raw-M"]);
    });

    it("emits a scheduled match verbatim, without calling replacement, when the signal aborts while it waits for a concurrency slot", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: " " },
        { isMatch: true, content: "B", streamIndices: [2, 3] }
      );
      strategy.matchToString.mockImplementation((match: string) => `raw-${match}`);
      const gate = Promise.withResolvers<void>();
      const ac = new AbortController();
      const replacement = vi.fn(async (match: string) => {
        await gate.promise;
        ac.abort();
        return asyncIterable(`<${match}>`);
      });
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy,
        stopReplacingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("A B");
      gate.resolve();
      await engine.end();

      expect(chunks).toEqual(["<A>", " ", "raw-B"]);
      expect(replacement).toHaveBeenCalledOnce();
      expect(held()).toBe(0);
    });

    it("emits a slot waiting for a permit verbatim once the signal aborts, without waiting for the permit", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [1, 2] }
      );
      const ac = new AbortController();
      const replacement = vi.fn(async (match: string) => asyncIterable(`<${match}>`));
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy: grantingOnly(1),
        stopReplacingSignal: ac.signal
      });
      engine.start(sink);
      await engine.write("AB");
      await setImmediate();
      expect(chunks).toEqual(["<A>"]);

      ac.abort();
      await setImmediate();
      expect(chunks).toEqual(["<A>", "B"]);

      await engine.end();
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("emits a nested() replacement's child match verbatim when its replacement had not been called before the signal aborted", async () => {
      const ac = new AbortController();
      const replacement = vi.fn(async (match: string) => {
        if (match === "A") return nested(asyncIterable("{{a1}}{{a2}}"));
        if (match === "a1") {
          await setImmediate();
          ac.abort();
        }
        return asyncIterable(`${match.toUpperCase()}!`);
      });
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: braceStrategy(),
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal
      });

      await runEngine(engine, sink, ["<{{A}}>"]);

      expect(chunks.join("")).toBe("<A1!{{a2}}>");
      expect(replacement.mock.calls.map(([match]) => match)).toEqual(["A", "a1"]);
    });

    it("lets a replacement already called finish while a queued one is emitted verbatim", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [1, 2] }
      );
      const ac = new AbortController();
      const replacement = vi.fn(async () =>
        (async function* () {
          yield "first";
          ac.abort();
          yield "second";
        })()
      );
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal
      });
      await runEngine(engine, sink, ["AB"]);

      expect(chunks).toEqual(["first", "second", "B"]);
      expect(replacement).toHaveBeenCalledOnce();
    });
  });
  describe("stopping the search once stopReplacingSignal aborts", () => {
    it("stops searching once onGuardExceeded aborts the signal partway through a chunk, scheduling no later match and emitting the rest of the chunk verbatim as one chunk", async () => {
      const ac = new AbortController();
      const concurrencyStrategy = new SemaphoreStrategy(4);
      const acquire = vi.spyOn(concurrencyStrategy, "acquire");
      const onGuardExceeded = vi.fn(() => ac.abort());
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: new StringAnchorSearchStrategy(["{{", "}}"], { maxBufferLength: 6, onGuardExceeded }),
        replacement: async (match) => asyncIterable(match.toUpperCase()),
        concurrencyStrategy,
        stopReplacingSignal: ac.signal
      });

      await runEngine(engine, sink, ["a{{123456789 {{x}} {{abcdefgh {{y}}"]);

      expect(chunks).toEqual(["a{{123456789 {{x}} {{abcdefgh {{y}}"]);
      expect(acquire).not.toHaveBeenCalled();
      expect(onGuardExceeded).toHaveBeenCalledOnce();
    });

    it("stops searching once onGuardExceeded aborts the signal in a search resumed after waiting for room, emitting the rest of the chunk verbatim as one chunk", async () => {
      const ac = new AbortController();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: new StringAnchorSearchStrategy(["{{", "}}"], { maxBufferLength: 6, onGuardExceeded: () => ac.abort() }),
        replacement: async (match) => asyncIterable(match.toUpperCase()),
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal,
        highWaterMark: 1
      });

      await runEngine(engine, sink, ["{{a}}{{b}}{{c}}{{d}} {{123456789 {{x}} {{y}}"]);

      expect(chunks.at(-1)).toBe(" {{123456789 {{x}} {{y}}");
    });

    it("stops searching once a replacement aborts the signal while write() waits for room, and flushes the rest of the chunk", async () => {
      const ac = new AbortController();
      const { strategy, counts } = mockSearchStrategy({
        chunk: [
          { isMatch: false, content: "a" },
          { isMatch: true, content: "1", streamIndices: [0, 1] },
          { isMatch: false, content: "b" },
          { isMatch: true, content: "2", streamIndices: [1, 2] },
          { isMatch: true, content: "3", streamIndices: [2, 3] }
        ],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, async () => asyncIterable("R"));
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal,
        highWaterMark: 1
      });

      await runEngine(engine, sink, ["chunk", "next"]);

      expect(chunks).toEqual(["a", "R", "b", "2", "3REST", "next"]);
      expect(counts.pulled).toBe(4);
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("stops settling once a replacement aborts the signal while end() waits for room", async () => {
      const ac = new AbortController();
      const { strategy, counts } = mockSearchStrategy({
        settled: [
          { isMatch: true, content: "M1", streamIndices: [0, 2] },
          { isMatch: true, content: "M2", streamIndices: [2, 4] },
          { isMatch: true, content: "M3", streamIndices: [4, 6] },
          { isMatch: true, content: "M4", streamIndices: [6, 8] }
        ],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, async () => asyncIterable("R"));
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(1),
        stopReplacingSignal: ac.signal,
        highWaterMark: 1
      });

      await runEngine(engine, sink, []);

      expect(chunks).toEqual(["R", "M2", "M3", "M4REST"]);
      expect(counts.pulled).toBe(3);
      expect(replacement).toHaveBeenCalledOnce();
    });
  });
});
