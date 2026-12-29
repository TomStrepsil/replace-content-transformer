import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { nested, type Nested } from "./nested.ts";
import type { Utf8Bytes } from "../types.ts";
import type { MatchResult } from "../../../test/utilities.ts";
import {
  asyncIterable,
  collectEngineSink,
  collectPacedEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../../test/utilities.ts";

import { braceStrategy } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("backpressure", () => {
    it("suspends write() once highWaterMark buffered slots are reached", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: true, content: "M", streamIndices: [2, 3] }
      );
      const gates = [0, 1, 2].map(() => Promise.withResolvers<AsyncIterable<string>>());
      let callCount = 0;

      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => gates[callCount++].promise,
        concurrencyStrategy: new SemaphoreStrategy(8),
        highWaterMark: 1
      });
      engine.start(sink);

      let writeResolved = false;
      const writePromise = engine.write("MMM").then(() => {
        writeResolved = true;
      });
      await setImmediate();
      expect(writeResolved).toBe(false);

      gates[0].resolve(asyncIterable("a"));
      await writePromise;
      expect(writeResolved).toBe(true);

      gates[1].resolve(asyncIterable("b"));
      gates[2].resolve(asyncIterable("c"));
      await engine.end();
    });

    const engineWith = (highWaterMark: unknown) => () =>
      new LookaheadTransformEngine({
        searchStrategy: mockSearchStrategyFactory(),
        replacement: async () => asyncIterable("R"),
        concurrencyStrategy: new SemaphoreStrategy(1),
        highWaterMark: highWaterMark as number
      });

    it.each([0, -1, Number.NaN, null, "32"])("rejects a highWaterMark of %j", (highWaterMark) => {
      expect(engineWith(highWaterMark)).toThrow(
        `highWaterMark must be a number of at least 1 (or Infinity), received ${String(highWaterMark)}`
      );
    });

    it("rejects a fractional highWaterMark", () => {
      expect(engineWith(1.5)).toThrow(
        "highWaterMark must be a whole number (or Infinity), received 1.5"
      );
    });

    it.each([1, Infinity, undefined])("accepts a highWaterMark of %j", (highWaterMark) => {
      expect(engineWith(highWaterMark)).not.toThrow();
    });

    it("suspends a write() with no match while more than highWaterMark slots are queued", async () => {
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(8),
        highWaterMark: 1
      });
      engine.start(sink);
      await engine.write("{{a}}");
      await engine.write("x");

      let writeResolved = false;
      const writePromise = engine.write("y").then(() => {
        writeResolved = true;
      });
      await setImmediate();
      expect(writeResolved).toBe(false);

      gate.resolve(asyncIterable("A"));
      await writePromise;
      await engine.end();
      expect(chunks).toEqual(["A", "x", "y"]);
    });

    it("keeps write() suspended after a resumed scan while the text it queued fills the queue", async () => {
      const gateA = Promise.withResolvers<AsyncIterable<string>>();
      const gateB = Promise.withResolvers<AsyncIterable<string>>();
      const gated = new Map([["a", gateA.promise], ["b", gateB.promise]]);
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async (match: string) => gated.get(match) ?? asyncIterable(match.toUpperCase()),
        concurrencyStrategy: new SemaphoreStrategy(8),
        highWaterMark: 1
      });
      engine.start(sink);

      let writeResolved = false;
      const writePromise = engine.write("{{a}}{{b}}{{c}}tail").then(() => {
        writeResolved = true;
      });
      gateA.resolve(asyncIterable("A"));
      await setImmediate();
      expect(writeResolved).toBe(false);

      gateB.resolve(asyncIterable("B"));
      await writePromise;
      await engine.end();
      expect(chunks).toEqual(["A", "B", "C", "tail"]);
    });

    it.each([
      { stage: "a chunk", paused: "chunk", scans: [["chunk"], [""]], settles: 1 },
      { stage: "the end of the stream", paused: "settled", scans: [["chunk"]], settles: 2 }
    ] as const)("resumes $stage paused on a full queue the way it was scanning", async ({ paused, scans, settles }) => {
      const steps: MatchResult[] = [
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: true, content: "M", streamIndices: [2, 3] },
        { isMatch: false, content: "tail" }
      ];
      const { strategy } = mockSearchStrategy({
        chunk: paused === "chunk" ? steps : [],
        settled: paused === "settled" ? steps : []
      });
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("R"),
        concurrencyStrategy: new SemaphoreStrategy(8),
        highWaterMark: 1
      });
      engine.start(sink);

      await engine.write("chunk");
      await engine.end();

      expect(chunks.join("")).toBe("RRRtail");
      expect(strategy.processChunk.mock.calls.map(([haystack]) => [haystack])).toEqual(scans);
      expect(strategy.settle).toHaveBeenCalledTimes(settles);
    });

    it("queues the text between two matches as one slot, however many pieces the strategy reports", async () => {
      const pieces = Array.from({ length: 100 }, (_, index): MatchResult => ({
        isMatch: false,
        content: String(index % 10)
      }));
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        ...pieces
      );
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        highWaterMark: 1
      });
      engine.start(sink);

      await engine.write("chunk");
      gate.resolve(asyncIterable("R"));
      await engine.end();

      expect(chunks).toEqual(["R", "0123456789".repeat(10)]);
    });

    describe("a sink with ready()", () => {
      function pacedEngine({
        concurrency = 1,
        replacement = async (match: string): Promise<AsyncIterable<string | Utf8Bytes> | Nested<string>> =>
          asyncIterable(match.toUpperCase()),
        stopReplacingSignal = undefined as AbortSignal | undefined
      } = {}) {
        const replace = vi.fn(replacement);
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          replacement: replace,
          concurrencyStrategy: new SemaphoreStrategy(concurrency),
          stopReplacingSignal
        });
        const paced = collectPacedEngineSink({ highWaterMark: 1 });
        engine.start(paced.sink);
        return { engine, replace, ...paced };
      }

      const transform = async (engine: LookaheadTransformEngine<unknown, string>, input: string) => {
        await engine.write(input);
        await engine.end();
      };

      it("holds end() open while ready() is pending after trailing text", async () => {
        const { engine, readToEnd } = pacedEngine();
        const ended = vi.fn();

        const transformed = transform(engine, "xx").then(ended);
        await setImmediate();

        expect(ended).not.toHaveBeenCalled();
        readToEnd();
        await transformed;
      });

      it.each([1, 2])(
        "calls no replacement beyond those already called while ready() is pending (concurrency %i)",
        async (concurrency) => {
          const { engine, replace } = pacedEngine({ concurrency });

          void transform(engine, "{{a}}{{b}}{{c}}");
          await setImmediate();

          expect(replace).toHaveBeenCalledTimes(concurrency);
        }
      );

      it("enqueues the rest of the output once ready() resolves", async () => {
        const { engine, chunks, readToEnd } = pacedEngine();

        const transformed = transform(engine, "{{a}}{{b}}{{c}}");
        await setImmediate();
        readToEnd();
        await transformed;

        expect(chunks.join("")).toBe("ABC");
      });

      it("enqueues nothing after text that fills downstream while ready() is pending", async () => {
        const { engine, chunks } = pacedEngine();

        void transform(engine, "xx{{a}}");
        await setImmediate();

        expect(chunks).toEqual(["xx"]);
      });

      it("reads no further piece of a replacement while ready() is pending", async () => {
        const piecesRead: string[] = [];
        const { engine } = pacedEngine({
          replacement: async () =>
            (async function* () {
              for (const piece of ["p", "q", "r"]) {
                piecesRead.push(piece);
                yield piece;
              }
            })()
        });

        void transform(engine, "{{a}}");
        await setImmediate();

        expect(piecesRead).toEqual(["p"]);
      });

      it("reads no piece of the first replacement while ready() is pending for output the adapter enqueued before it, as a byte order mark", async () => {
        const piecesRead: string[] = [];
        const { engine, sink } = pacedEngine({
          replacement: async () =>
            (async function* () {
              piecesRead.push("p");
              yield "p";
            })()
        });
        sink.enqueue("\uFEFF");

        void transform(engine, "{{a}}");
        await setImmediate();

        expect(piecesRead).toEqual([]);
      });

      it("calls the next replacement only once ready() resolves after what the last ends with, as a character its bytes leave unfinished", async () => {
        const { engine, replace } = pacedEngine({ replacement: async () => asyncIterable(Uint8Array.of(0xc2)) });

        void transform(engine, "{{a}}{{b}}");
        await setImmediate();

        expect(replace).toHaveBeenCalledOnce();
      });

      it("calls no replacement for the matches of a nested() replacement beyond those already called while ready() is pending", async () => {
        const { engine, replace } = pacedEngine({
          concurrency: 2,
          replacement: async (match) =>
            match === "a" ? nested(asyncIterable("{{x}}{{y}}{{z}}")) : asyncIterable(match.toUpperCase())
        });

        void transform(engine, "{{a}}");
        await setImmediate();

        expect(replace.mock.calls.map(([match]) => match)).toEqual(["a", "x", "y"]);
      });

      it("enqueues the rest of a nested() replacement once ready() resolves", async () => {
        const { engine, chunks, readToEnd } = pacedEngine({
          concurrency: 2,
          replacement: async (match) =>
            match === "a" ? nested(asyncIterable("{{x}}{{y}}{{z}}")) : asyncIterable(match.toUpperCase())
        });

        const transformed = transform(engine, "{{a}}");
        await setImmediate();
        readToEnd();
        await transformed;

        expect(chunks.join("")).toBe("XYZ");
      });

      it("emits the matches whose replacements it had not called verbatim, when stopReplacingSignal aborts while ready() is pending", async () => {
        const controller = new AbortController();
        const { engine, chunks, replace, readToEnd } = pacedEngine({ stopReplacingSignal: controller.signal });

        const transformed = transform(engine, "{{a}}{{b}}{{c}}");
        await setImmediate();
        controller.abort();
        readToEnd();
        await transformed;

        expect(replace).toHaveBeenCalledTimes(1);
        expect(chunks.join("")).toBe("A{{b}}{{c}}");
      });

      it("settles end() once cancel() is called while ready() is pending, enqueuing nothing more", async () => {
        const { engine, chunks, replace } = pacedEngine();

        const transformed = transform(engine, "{{a}}{{b}}{{c}}");
        await setImmediate();
        const enqueued = [...chunks];
        engine.cancel();
        await transformed;

        expect(replace).toHaveBeenCalledTimes(1);
        expect(chunks).toEqual(enqueued);
      });
    });
  });
});
