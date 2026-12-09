import { describe, it, expect, expectTypeOf, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine, type LookaheadReplacementFn } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import type { SlotTreeNode } from "./slot-tree/types.ts";
import { nested, type Nested } from "./nested.ts";
import type { Utf8Bytes } from "../types.ts";
import type { MatchResult } from "../../../test/utilities.ts";
import {
  asyncIterable,
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../../test/utilities.ts";

import { braceStrategy, runEngine } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("nested re-scanning", () => {
    it("re-scans a nested() source that is a sync iterable, reading it as for await does", async () => {
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async (match, { depth }) =>
          depth === 0 ? nested(["<{{y}}>"] as unknown as AsyncIterable<string>) : asyncIterable(match.toUpperCase()),
        concurrencyStrategy: new SemaphoreStrategy(2)
      });

      await runEngine(engine, sink, ["a{{x}}b"]);

      expect(chunks.join("")).toBe("a<Y>b");
    });

    it("types a Nested with no type argument as a source of strings, as it was before nested() took bytes", () => {
      expectTypeOf<Nested["source"]>().toEqualTypeOf<AsyncIterable<string>>();
    });

    it("accepts a nested() source typed as yielding strings and bytes from a replacement", () => {
      expectTypeOf(nested(asyncIterable<string | Utf8Bytes>())).toExtend<
        Awaited<ReturnType<LookaheadReplacementFn<string>>>
      >();
    });

    it("spawns a child engine to re-scan nested() content", async () => {
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) => {
          const steps: MatchResult[] = [];
          const re = /\{\{(\w+)\}\}/g;
          let last = 0;
          let regexMatch: RegExpExecArray | null;
          while ((regexMatch = re.exec(chunk)) !== null) {
            if (regexMatch.index > last) {
              steps.push({ isMatch: false, content: chunk.slice(last, regexMatch.index) });
            }
            steps.push({
              isMatch: true,
              content: regexMatch[0],
              streamIndices: [regexMatch.index, re.lastIndex]
            });
            last = re.lastIndex;
          }
          if (last < chunk.length) {
            steps.push({ isMatch: false, content: chunk.slice(last) });
          }
          return steps;
        } });

      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (match) => {
          if (match === "{{outer}}")
            return nested(asyncIterable("[{{leaf}}]"));
          if (match === "{{leaf}}") return asyncIterable("LEAF");
          return asyncIterable(match);
        }
      });
      await runEngine(engine, sink, ["<{{outer}}>"]);
      expect(chunks.join("")).toBe("<[LEAF]>");
    });

    it("attaches nested match slots to the parent slot in the slot tree", async () => {
      const scheduled: SlotTreeNode[] = [];
      const spy: ConcurrencyStrategy = {
        async acquire(node) {
          scheduled.push(node);
          return () => {};
        }
      };
      let callCount = 0;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) => [
        {
          isMatch: true,
          content: callCount++ === 0 ? "outer" : "inner",
          streamIndices: [0, chunk.length]
        }
      ] });

      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy: spy,
        replacement: async (match) => {
          if (match === "outer") return nested(asyncIterable("inner"));
          return asyncIterable("LEAF");
        }
      });
      await runEngine(engine, sink, ["outer"]);

      expect(scheduled).toHaveLength(2);
      expect(scheduled[0].parent).toBeNull();
      expect(scheduled[1].parent).toBe(scheduled[0]);
    });

    it("wakes the consumer when a child enqueue arrives after the consumer has begun waiting", async () => {
      const gate = Promise.withResolvers<void>();
      async function* nestedSource(): AsyncGenerator<string> {
        yield "first ";
        await gate.promise;
        yield "second";
      }

      let callCount = 0;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) =>
        callCount++ === 0
          ? [{ isMatch: true, content: "M", streamIndices: [0, 1] }]
          : [{ isMatch: false, content: chunk }] });

      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy: new SemaphoreStrategy(2),
        replacement: async () => nested(nestedSource())
      });
      engine.start(sink);
      await engine.write("M");

      await vi.waitFor(() => expect(chunks.join("")).toBe("first "));

      gate.resolve();
      await engine.end();
      expect(chunks.join("")).toBe("first second");
    });

    it.each<[string, (engine: LookaheadTransformEngine<object, string>, abandon: AbortController) => void]>([
      ["cancel()", (engine) => engine.cancel()],
      ["abandonPendingSignal", (_engine, abandon) => abandon.abort()]
    ])("closes the source of a nested() replacement abandoned by %s", async (_, abandonSlot) => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] }
      );
      const abandon = new AbortController();
      const gate = Promise.withResolvers<ReturnType<typeof nested>>();
      let sourceCancelled = false;
      const source = new ReadableStream<string>({
        pull(controller) {
          controller.enqueue("nested");
        },
        cancel() {
          sourceCancelled = true;
        }
      });
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        abandonPendingSignal: abandon.signal
      });
      engine.start(collectEngineSink().sink);
      await engine.write("M");

      abandonSlot(engine, abandon);
      await engine.end();
      gate.resolve(nested(source));
      await setImmediate();

      expect(sourceCancelled).toBe(true);
    });

    it("surfaces an error thrown while iterating the nested source", async () => {
      async function* failingSource(): AsyncGenerator<string> {
        yield "ok ";
        throw new Error("source failed");
      }
      let callCount = 0;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) =>
        callCount++ === 0
          ? [{ isMatch: true, content: "M", streamIndices: [0, 1] }]
          : [{ isMatch: false, content: chunk }] });

      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy: new SemaphoreStrategy(2),
        replacement: async () => nested(failingSource())
      });
      engine.start(sink);
      await engine.write("M");
      await expect(engine.end()).rejects.toThrow("source failed");
    });

    it("surfaces a child engine failure via the nested bridge", async () => {
      let callCount = 0;
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) => [
        {
          isMatch: true,
          content: callCount++ === 0 ? "outer" : "inner",
          streamIndices: [0, chunk.length]
        }
      ] });

      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy: new SemaphoreStrategy(2),
        replacement: async (match) => {
          if (match === "outer") return nested(asyncIterable("inner"));
          throw new Error("inner boom");
        }
      });
      engine.start(sink);
      await engine.write("outer");
      await expect(engine.end()).rejects.toThrow("inner boom");
    });

    it("supports deeper (>1 level) nesting", async () => {
      const { strategy } = mockSearchStrategy({ chunk: (chunk: string) => [
          { isMatch: true, content: chunk, streamIndices: [0, chunk.length] }
        ] });

      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine<object, string>({
        searchStrategy: strategy,
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (match) => {
          if (match === "L0") return nested(asyncIterable("L1"));
          if (match === "L1") return nested(asyncIterable("L2"));
          if (match === "L2") return asyncIterable("LEAF");
          return asyncIterable(match);
        }
      });
      await runEngine(engine, sink, ["L0"]);
      expect(chunks.join("")).toBe("LEAF");
    });
  });
});
