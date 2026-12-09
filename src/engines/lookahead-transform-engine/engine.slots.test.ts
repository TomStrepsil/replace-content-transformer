import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import type { SlotTreeNode } from "./slot-tree/types.ts";
import { nested } from "./nested.ts";
import {
  asyncIterable,
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../../test/utilities.ts";

import { runEngine } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("text slots", () => {
    it("emits non-match text directly to the sink", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "hello " },
        { isMatch: false, content: "world" }
      );
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("unused"),
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      await runEngine(engine, sink, ["hello world"]);
      expect(chunks.join("")).toBe("hello world");
    });

    it("emits the search-strategy flush tail when non-empty", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "head "
      });
      strategy.flush.mockReturnValue("tail");
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable(""),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      await runEngine(engine, sink, ["head "]);
      expect(chunks.join("")).toBe("head tail");
      expect(strategy.flush).toHaveBeenCalledOnce();
    });

    it("does not emit a tail slot when flush returns an empty string", async () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "only"
      });
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable(""),
        concurrencyStrategy: new SemaphoreStrategy(1)
      });
      await runEngine(engine, sink, ["only"]);
      expect(chunks).toEqual(["only"]);
    });

    it("enqueues every settled result before closing the queue on end()", async () => {
      const { strategy } = mockSearchStrategy({
        chunk: [{ isMatch: true, content: "M", streamIndices: [0, 1] }],
        settled: [
          { isMatch: false, content: "T1" },
          { isMatch: true, content: "M", streamIndices: [1, 2] },
          { isMatch: false, content: "T2" },
          { isMatch: true, content: "M", streamIndices: [3, 4] },
          { isMatch: false, content: "T3" }
        ]
      });
      const gate = Promise.withResolvers<AsyncIterable<string>>();
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: () => gate.promise,
        concurrencyStrategy: new SemaphoreStrategy(1),
        highWaterMark: 1
      });
      engine.start(sink);
      await engine.write("M");

      const endPromise = engine.end();
      gate.resolve(asyncIterable("R"));
      await endPromise;
      expect(chunks).toEqual(["R", "T1", "R", "T2", "R", "T3"]);
    });
  });
  describe("match slots", () => {
    it("emits replacement iterable chunks in place of each match", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "M", streamIndices: [4, 5] },
        { isMatch: false, content: " post" }
      );
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("A1", "A2"),
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      await runEngine(engine, sink, ["pre M post"]);
      expect(chunks.join("")).toBe("pre A1A2 post");
    });

    it("preserves output order across multiple matches even when later ones resolve first", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "-" },
        { isMatch: true, content: "B", streamIndices: [2, 3] }
      );
      const gateA = Promise.withResolvers<AsyncIterable<string>>();
      const gateB = Promise.withResolvers<AsyncIterable<string>>();
      let callCount = 0;

      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () =>
          callCount++ === 0 ? gateA.promise : gateB.promise,
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      engine.start(sink);
      await engine.write("A-B");

      // Later match resolves first.
      gateB.resolve(asyncIterable("b"));
      await setImmediate();
      expect(chunks).toEqual([]);

      gateA.resolve(asyncIterable("a"));
      await engine.end();
      expect(chunks.join("")).toBe("a-b");
    });

    it("initiates later replacement work eagerly while earlier work is pending", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [1, 2] }
      );
      const firstGate = Promise.withResolvers<AsyncIterable<string>>();
      const started: number[] = [];
      let callCount = 0;

      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => {
          const callIndex = callCount++;
          started.push(callIndex);
          return callIndex === 0 ? firstGate.promise : asyncIterable("b");
        },
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      engine.start(sink);
      await engine.write("AB");
      expect(started).toEqual([0, 1]);
      firstGate.resolve(asyncIterable("a"));
      await engine.end();
    });

    it("passes match and context (matchIndex, streamIndices) to the replacement function", async () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [3, 4] }
      );
      const replacement = vi.fn(async () => asyncIterable(""));

      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(2)
      });
      await runEngine(engine, sink, ["AB"]);

      expect(replacement).toHaveBeenNthCalledWith(1, "A", { matchIndex: 0, streamIndices: [0, 1], depth: 0, signal: expect.any(AbortSignal) });
      expect(replacement).toHaveBeenNthCalledWith(2, "B", { matchIndex: 1, streamIndices: [3, 4], depth: 0, signal: expect.any(AbortSignal) });
    });

    it("hands each match's slot to the concurrency strategy with a null parent at the root", async () => {
      const scheduled: SlotTreeNode[] = [];
      const spy: ConcurrencyStrategy = {
        async acquire(node) {
          scheduled.push(node);
          return () => {};
        }
      };
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: true, content: "B", streamIndices: [1, 2] }
      );
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("x"),
        concurrencyStrategy: spy
      });
      await runEngine(engine, sink, ["AB"]);
      expect(scheduled).toHaveLength(2);
      expect(scheduled.map((slot) => slot.siblingIndex)).toEqual([0, 1]);
      expect(scheduled.every((slot) => slot.parent === null)).toBe(true);
    });
  });
  describe("depth in ReplacementContext", () => {
    function matchAllStrategy() {
      return mockSearchStrategy({
    chunk: (chunk: string) => [{ isMatch: true, content: chunk, streamIndices: [0, chunk.length] }]
  }).strategy;
    }

    it("passes depth 0 for top-level matches", async () => {
      const depths: number[] = [];
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchAllStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (_match, ctx) => {
          depths.push(ctx.depth);
          return asyncIterable("x");
        }
      });
      await runEngine(engine, sink, ["A", "B"]);
      expect(depths).toEqual([0, 0]);
    });

    it("passes depth 1 for matches inside a nested() replacement", async () => {
      const depths: number[] = [];
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchAllStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (_match, ctx) => {
          depths.push(ctx.depth);
          if (ctx.depth === 0) return nested(asyncIterable("inner"));
          return asyncIterable("leaf");
        }
      });
      await runEngine(engine, sink, ["outer"]);
      expect(depths).toEqual([0, 1]);
    });

    it("increments depth by 1 per nesting level", async () => {
      const depths: number[] = [];
      const { sink } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: matchAllStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (_match, ctx) => {
          depths.push(ctx.depth);
          if (ctx.depth === 0) return nested(asyncIterable("d1"));
          if (ctx.depth === 1) return nested(asyncIterable("d2"));
          return asyncIterable("leaf");
        }
      });
      await runEngine(engine, sink, ["d0"]);
      expect(depths).toEqual([0, 1, 2]);
    });
  });
});
