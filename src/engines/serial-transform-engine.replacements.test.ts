import { describe, it, expect, vi } from "vitest";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import {
  collectEngineSink,
  mockSearchStrategy,
  mockSearchStrategyFactory
} from "../../test/utilities.ts";

import { runEngine, outputOf, nextReadOnce } from "../../test/engines/serial-transform-engine-fixtures.ts";

describe("SerialTransformEngine", () => {
  describe("non-match passthrough", () => {
    it("passes non-match content to the sink", () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "hello " },
        { isMatch: false, content: "world" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => "UNUSED"
      });
      expect(outputOf(engine, ["hello world"])).toBe("hello world");
    });
  });
  describe("string replacement", () => {
    it("replaces a match with a static string", () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "OLD", streamIndices: [4, 7] },
        { isMatch: false, content: " post" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "NEW"
      });
      expect(outputOf(engine, ["pre OLD post"])).toBe("pre NEW post");
    });

    it("replaces with the function return value", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const fn = vi.fn().mockReturnValue("Y");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: fn
      });
      runEngine(engine, ["X"]);
      expect(fn).toHaveBeenCalledWith("X", {
        matchIndex: 0,
        streamIndices: [0, 1],
        signal: expect.any(AbortSignal)
      });
    });

    it("increments matchIndex across chunks", () => {
      let call = 0;
      const { strategy } = mockSearchStrategy({
        chunk: () => {
          const start = call++ * 10;
          return [{ isMatch: true, content: "M", streamIndices: [start, start + 1] }];
        }
      });
      const fn = vi.fn().mockReturnValue("R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: fn
      });
      runEngine(engine, ["M", "M", "M"]);
      expect(fn).toHaveBeenNthCalledWith(
        1,
        "M",
        expect.objectContaining({ matchIndex: 0 })
      );
      expect(fn).toHaveBeenNthCalledWith(
        2,
        "M",
        expect.objectContaining({ matchIndex: 1 })
      );
      expect(fn).toHaveBeenNthCalledWith(
        3,
        "M",
        expect.objectContaining({ matchIndex: 2 })
      );
    });
  });
  describe("iterable replacement", () => {
    it("emits all items from an iterable return value", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => ["A", "B", "C"]
      });
      expect(outputOf(engine, ["X"])).toBe("ABC");
    });

    it("emits items from a generator return value", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: function* () {
          yield "P";
          yield "Q";
        }
      });
      expect(outputOf(engine, ["X"])).toBe("PQ");
    });

    it("reads its iterator's next() method once, as for...of does", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => nextReadOnce(["P", "Q"])
      });
      expect(outputOf(engine, ["X"])).toBe("PQ");
    });

    it.each([undefined, null])("skips an item that is %s", (item) => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => ["A", item as unknown as string, "B"]
      });
      expect(outputOf(engine, ["X"])).toBe("AB");
    });

    it("converts an item that is neither a string nor bytes to a string", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => [1, 2] as unknown as string[]
      });
      expect(outputOf(engine, ["X"])).toBe("12");
    });

    it("throws the error from converting an item to a string", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: true,
        content: "X",
        streamIndices: [0, 1]
      });
      const unconvertible = {
        toString: () => {
          throw new Error("boom");
        }
      } as unknown as string;
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => [unconvertible]
      });
      engine.start(collectEngineSink().sink);

      expect(() => engine.write("X")).toThrow("boom");
    });
  });
  describe("multi-chunk state", () => {
    it("preserves strategy state across write() calls — partial match completes in later chunk", () => {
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
        replacement: "NEW"
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.write("text OL");
      engine.write("D end");
      engine.end();
      expect(chunks.join("")).toBe("text NEW end");
    });

    it("handles a match at the very start of a chunk", () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "HELLO", streamIndices: [0, 5] },
        { isMatch: false, content: " world" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "HI"
      });
      expect(outputOf(engine, ["HELLO world"])).toBe("HI world");
    });
  });
  describe("multiple matches per chunk", () => {
    it("replaces all matches in a single chunk", () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "A", streamIndices: [0, 1] },
        { isMatch: false, content: "-" },
        { isMatch: true, content: "B", streamIndices: [2, 3] }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "X"
      });
      expect(outputOf(engine, ["A-B"])).toBe("X-X");
    });

    it("replaces with different iterable per match index", () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: true, content: "M", streamIndices: [0, 1] },
        { isMatch: false, content: "-" },
        { isMatch: true, content: "M", streamIndices: [2, 3] }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (_match, ctx) => [
          `${ctx.matchIndex}a`,
          `${ctx.matchIndex}b`
        ]
      });
      expect(outputOf(engine, ["M-M"])).toBe("0a0b-1a1b");
    });

    it("emits nothing for a match when replacement returns an empty iterable", () => {
      const strategy = mockSearchStrategyFactory(
        { isMatch: false, content: "pre " },
        { isMatch: true, content: "X", streamIndices: [4, 5] },
        { isMatch: false, content: " post" }
      );
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: () => []
      });
      expect(outputOf(engine, ["pre X post"])).toBe("pre  post");
    });
  });
  describe("end / flush", () => {
    it("emits strategy tail on end()", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "a"
      });
      strategy.flush.mockReturnValue("TAIL");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "R"
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.write("a");
      const written = chunks.join("");
      engine.end();
      expect(chunks.join("")).toBe(`${written}TAIL`);
    });

    it("emits nothing on end() when flush returns empty string", () => {
      const strategy = mockSearchStrategyFactory({
        isMatch: false,
        content: "a"
      });
      strategy.flush.mockReturnValue("");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: "R"
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      engine.write("a");
      const enqueuedBeforeEnd = chunks.length;
      engine.end();
      expect(chunks).toHaveLength(enqueuedBeforeEnd);
    });
  });
});
