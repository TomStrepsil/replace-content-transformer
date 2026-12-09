import { describe, it, expect, vi } from "vitest";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import type { MatchResult } from "../../test/utilities.ts";
import {
  abortingOnFirstCall,
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../test/utilities.ts";

import { outputOf, runEngineAsync } from "../../test/engines/serial-transform-engine-fixtures.ts";

describe("SerialTransformEngine", () => {
  describe("settle and flush around an abort", () => {
    it("flushes the held text, without settling it, on the first aborted chunk", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "unused"
      });
      strategy.settle = vi.fn();
      strategy.flush.mockReturnValueOnce("before MATCH").mockReturnValue("");

      const replacement = vi.fn().mockReturnValue("R");
      const ac = new AbortController();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });

      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      ac.abort();
      engine.write("passthrough");
      engine.end();

      expect(chunks.join("")).toBe("before MATCHpassthrough");
      expect(strategy.settle).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
    });

    it("flushes rather than settles at end() when the signal aborted after the last chunk", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "a"
      });
      strategy.settle = vi.fn();
      strategy.flush.mockReturnValue("xMATCH");

      const replacement = vi.fn().mockReturnValue("R");
      const ac = new AbortController();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });

      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.write("a");
      ac.abort();
      engine.end();

      expect(chunks.join("")).toBe("axMATCH");
      expect(strategy.settle).not.toHaveBeenCalled();
      expect(replacement).not.toHaveBeenCalled();
    });

    it("applies the replacement to a match settled by end() when nothing aborted", () => {
      const { strategy } = mockSearchStrategy({
        chunk: [{ isMatch: false, content: "a" }],
        settled: [{ isMatch: true, content: "MATCH", streamIndices: [1, 6] }]
      });

      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "R"
      });

      expect(outputOf(engine, ["a"])).toBe("aR");
    });

    it("drops an empty flush rather than enqueuing an empty chunk", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "a"
      });

      const ac = new AbortController();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "R",
        stopReplacingSignal: ac.signal
      });

      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      ac.abort();
      engine.write("passthrough");
      engine.end();

      expect(chunks).not.toContain("");
    });
  });
  describe("stopReplacingSignal", () => {
    it("passes chunk through without calling replacement when already aborted", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const fn = vi.fn().mockReturnValue("R");
      const ac = new AbortController();
      ac.abort();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: fn,
        stopReplacingSignal: ac.signal
      });
      expect(outputOf(engine, ["X"])).toBe("X");
      expect(fn).not.toHaveBeenCalled();
    });

    it("flushes buffered tail once on first aborted chunk, then passes subsequent chunks through", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "a"
      });
      // Real strategy: returns buffer on first flush, then "" once consumed.
      strategy.flush.mockReturnValueOnce("BUF").mockReturnValue("");
      const ac = new AbortController();
      ac.abort();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "R",
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.write("X");
      engine.write("Y");
      engine.end();
      expect(chunks.join("")).toBe("BUFXY");
    });

    it("stops replacement mid-chunk when signal is aborted inside the replacement fn", () => {
      const ac = new AbortController();
      let call = 0;
      const { strategy } = mockSearchStrategy({
        chunk: [
          { isMatch: true, content: "A", streamIndices: [0, 1] },
          { isMatch: true, content: "B", streamIndices: [1, 2] }
        ]
      });
      const fn = vi.fn().mockImplementation(() => {
        if (call++ === 0) ac.abort();
        return "R";
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: fn,
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.write("AB");
      engine.end();
      expect(fn).toHaveBeenCalledTimes(1);
      expect(chunks.join("")).toBe("RB");
    });
  });
  describe("stopping the search once stopReplacingSignal aborts", () => {
    const match = (content: string): MatchResult => ({
      isMatch: true,
      content,
      streamIndices: [0, 1]
    });
    const nonMatch = (content: string): MatchResult => ({
      isMatch: false,
      content
    });

    it("stops searching once a replacement aborts the signal, and flushes the rest of the chunk", () => {
      const ac = new AbortController();
      const { strategy, counts } = mockSearchStrategy({
        chunk: [nonMatch("a"), match("1"), nonMatch("b"), match("2"), match("3")],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, () => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });

      expect(outputOf(engine, ["chunk", "next"])).toBe("aRb23RESTnext");
      expect(counts.pulled).toBe(2);
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("stops settling at end() once a settled match's replacement aborts the signal", () => {
      const ac = new AbortController();
      const { strategy, counts } = mockSearchStrategy({
        settled: [match("M1"), match("M2"), match("M3")],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, () => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });

      expect(outputOf(engine, [])).toBe("RM2M3REST");
      expect(counts.pulled).toBe(1);
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("does not replace a match found after the sink aborts the signal mid-scan", () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [nonMatch("a"), match("1"), nonMatch("b")],
        rest: "REST"
      });
      const replacement = vi.fn(() => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });
      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk) => {
          chunks.push(chunk);
          ac.abort();
        },
        error: () => {}
      });

      engine.write("chunk");
      engine.end();

      expect(chunks.join("")).toBe("a1bREST");
      expect(replacement).not.toHaveBeenCalled();
    });

    it("does not call the replacement again once the sink aborts the signal on a replacement's output", () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [match("1"), nonMatch("b"), match("2"), nonMatch("c")],
        rest: "REST"
      });
      const replacement = vi.fn(() => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });
      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk) => {
          chunks.push(chunk);
          if (chunk.includes("R")) ac.abort();
        },
        error: () => {}
      });

      engine.write("chunk");
      engine.end();

      expect(chunks.join("")).toBe("Rb2cREST");
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("lets an iterable replacement see the sink abort the signal on one of its pieces before it yields the next", () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [match("1"), nonMatch("b"), match("2")],
        rest: "REST"
      });
      const replacement = vi.fn(function* () {
        yield "A";
        yield ac.signal.aborted ? "B" : "C";
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });
      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk) => {
          chunks.push(chunk);
          ac.abort();
        },
        error: () => {}
      });

      engine.write("chunk");
      engine.end();

      expect(chunks.join("")).toBe("ABb2REST");
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("ends an iterable replacement that yields until the sink aborts the signal", () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({ chunk: [match("1")] });
      const yieldsUntilAborted = function* () {
        for (let piece = 0; piece < 100 && !ac.signal.aborted; piece++) yield "x";
      };
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: yieldsUntilAborted,
        stopReplacingSignal: ac.signal
      });
      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk) => {
          chunks.push(chunk);
          if (chunks.join("").length === 3) ac.abort();
        },
        error: () => {}
      });

      engine.write("chunk");
      engine.end();

      expect(chunks.join("")).toBe("xxx");
    });
  });
  describe("stopReplacingSignal, with asynchronous replacements", () => {

    it("flushes buffered tail on first aborted chunk then passes subsequent chunks through", async () => {
      const strategy = mockSearchStrategyFactory({ isMatch: false, content: "a" });
      strategy.flush.mockReturnValueOnce("BUF").mockReturnValue("");
      const ac = new AbortController();
      ac.abort();
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: async () => "R",
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("X");
      await engine.write("Y");
      await engine.end();
      expect(chunks.join("")).toBe("BUFXY");
    });
  });
  describe("stopping the search once stopReplacingSignal aborts, with asynchronous replacements", () => {
    const match = (content: string): MatchResult => ({
      isMatch: true,
      content,
      streamIndices: [0, 1]
    });
    const nonMatch = (content: string): MatchResult => ({
      isMatch: false,
      content
    });

    it("does not replace a match found after the sink aborts the signal mid-scan", async () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [nonMatch("a"), match("1"), nonMatch("b")],
        rest: "REST"
      });
      const replacement = vi.fn(async () => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });
      const chunks: string[] = [];
      engine.start({
        enqueue: (chunk) => {
          chunks.push(chunk);
          ac.abort();
        },
        error: () => {}
      });

      await engine.write("chunk");
      await engine.end();

      expect(chunks.join("")).toBe("a1bREST");
      expect(replacement).not.toHaveBeenCalled();
    });

    it("stops searching once a replacement aborts the signal, and flushes the rest of the chunk", async () => {
      const ac = new AbortController();
      const { strategy, counts } = mockSearchStrategy({
        chunk: [nonMatch("a"), match("1"), nonMatch("b"), match("2"), match("3")],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, async () => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });

      expect(await runEngineAsync(engine, ["chunk", "next"])).toEqual([
        "a",
        "R",
        "b23REST",
        "next"
      ]);
      expect(counts.pulled).toBe(2);
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("stops settling at end() once a settled match's replacement aborts the signal", async () => {
      const ac = new AbortController();
      const { strategy, counts } = mockSearchStrategy({
        settled: [match("M1"), match("M2"), match("M3")],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, async () => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);

      await engine.end();

      expect(chunks).toEqual(["R", "M2M3REST"]);
      expect(counts.pulled).toBe(1);
      expect(replacement).toHaveBeenCalledOnce();
    });

    const begunReplacements = [
      { form: "an iterable", returning: (pieces: () => Iterable<string>) => pieces() },
      {
        form: "an async iterable",
        returning: (pieces: () => Iterable<string>) => ({
          async *[Symbol.asyncIterator]() {
            yield* pieces();
          }
        })
      },
      {
        form: "a Promise of an iterable",
        returning: (pieces: () => Iterable<string>) => Promise.resolve(pieces())
      },
      {
        form: "a Promise of an async iterable",
        returning: (pieces: () => Iterable<string>) =>
          Promise.resolve({
            async *[Symbol.asyncIterator]() {
              yield* pieces();
            }
          })
      }
    ];

    it.each(begunReplacements)(
      "completes $form replacement that aborts the signal partway through",
      async ({ returning }) => {
        const ac = new AbortController();
        const { strategy } = mockSearchStrategy({
          chunk: [match("1"), nonMatch("b"), match("2")],
          rest: "REST"
        });
        const replacement = vi.fn(() =>
          returning(function* () {
            yield "A";
            ac.abort();
            yield "B";
            yield "C";
          })
        );
        const engine = new SerialTransformEngine({
          searchStrategy: strategy,
          replacement,
          stopReplacingSignal: ac.signal
        });
        const { sink, chunks } = collectEngineSink();
        engine.start(sink);

        await engine.write("chunk");
        await engine.end();

        expect(chunks.join("")).toBe("ABCb2REST");
        expect(replacement).toHaveBeenCalledOnce();
      }
    );

    it.each(begunReplacements)(
      "completes $form replacement when the sink aborts the signal on receiving a piece of it",
      async ({ returning }) => {
        const ac = new AbortController();
        const { strategy } = mockSearchStrategy({
          chunk: [match("1"), nonMatch("b"), match("2")],
          rest: "REST"
        });
        const replacement = vi.fn(() =>
          returning(function* () {
            yield "A";
            yield "B";
            yield "C";
          })
        );
        const engine = new SerialTransformEngine({
          searchStrategy: strategy,
          replacement,
          stopReplacingSignal: ac.signal
        });
        const chunks: string[] = [];
        engine.start({
          enqueue: (chunk) => {
            chunks.push(chunk);
            if (chunk.includes("A")) ac.abort();
          },
          error: () => {}
        });

        await engine.write("chunk");
        await engine.end();

        expect(chunks.join("")).toBe("ABCb2REST");
        expect(replacement).toHaveBeenCalledOnce();
      }
    );
  });
});
