import { describe, it, expect, vi } from "vitest";
import { constants } from "node:buffer";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import {
  abortingOnFirstCall,
  collectEngineSink,
  mockSearchStrategy
} from "../../test/utilities.ts";

import { runEngine, match, nonMatch } from "../../test/engines/serial-transform-engine-fixtures.ts";

describe("SerialTransformEngine", () => {
  describe("one output chunk per call", () => {
    it("enqueues once per write() and once per end(), however many results each reports", () => {
      const { strategy } = mockSearchStrategy({
        chunk: (haystack) => [
          nonMatch(`<${haystack}>`),
          match("M", 0),
          nonMatch("-"),
          match("M", 2)
        ],
        settled: [match("S", 0), nonMatch("."), match("S", 2)]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: (content) => [content.toLowerCase(), "!"]
      });

      expect(runEngine(engine, ["1", "2"])).toEqual([
        "<1>m!-m!",
        "<2>m!-m!",
        "s!.s!"
      ]);
    });

    it.each([
      { deferred: undefined, expected: ["a", "R", "b", "R"] },
      { deferred: false, expected: ["a", "R", "b", "R"] },
      { deferred: true, expected: ["aRbR"] }
    ])(
      "with a stopReplacingSignal, enqueues before and after each replacement unless the sink reports delivery as deferred ($deferred)",
      ({ deferred, expected }) => {
        const { strategy } = mockSearchStrategy({
          chunk: [nonMatch("a"), match("1", 1), nonMatch("b"), match("2", 3)]
        });
        const engine = new SerialTransformEngine({
          searchStrategy: strategy,
          replacement: "R",
          stopReplacingSignal: new AbortController().signal
        });
        const { sink, chunks } = collectEngineSink();
        engine.start(
          deferred === undefined ? sink : { ...sink, deliveryDeferred: deferred }
        );

        engine.write("a1b2");
        engine.end();

        expect(chunks).toEqual(expected);
      }
    );

    it.each([
      { deferred: undefined, expected: ["a", "P", "Q", "b"] },
      { deferred: false, expected: ["a", "P", "Q", "b"] },
      { deferred: true, expected: ["aPQb"] }
    ])(
      "with a stopReplacingSignal, enqueues each piece of an iterable replacement unless the sink reports delivery as deferred ($deferred)",
      ({ deferred, expected }) => {
        const { strategy } = mockSearchStrategy({
          chunk: [nonMatch("a"), match("1", 1), nonMatch("b")]
        });
        const engine = new SerialTransformEngine({
          searchStrategy: strategy,
          replacement: () => ["P", "Q"],
          stopReplacingSignal: new AbortController().signal
        });
        const { sink, chunks } = collectEngineSink();
        engine.start(
          deferred === undefined ? sink : { ...sink, deliveryDeferred: deferred }
        );

        engine.write("a1b");
        engine.end();

        expect(chunks).toEqual(expected);
      }
    );

    it("stops at the replacement that aborts the signal when the sink reports delivery as deferred", () => {
      const ac = new AbortController();
      const { strategy } = mockSearchStrategy({
        chunk: [nonMatch("a"), match("1", 1), nonMatch("b"), match("2", 3)],
        rest: "REST"
      });
      const replacement = abortingOnFirstCall(ac, () => "R");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement,
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start({ ...sink, deliveryDeferred: true });

      engine.write("a1b2");
      engine.end();

      expect(chunks.join("")).toBe("aRb2REST");
      expect(replacement).toHaveBeenCalledOnce();
    });

    it("delivers the output of a write() longer than the longest string the runtime can build", () => {
      const replacementLength = Math.ceil(constants.MAX_STRING_LENGTH / 4);
      const matches = 5;
      const { strategy } = mockSearchStrategy({
        chunk: Array.from({ length: matches }, (_, i) => match("M", i))
      });
      const replacement = "x".repeat(replacementLength);
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement
      });
      let delivered = 0;
      engine.start({
        enqueue: (chunk) => {
          delivered += chunk.length;
        },
        error: () => {}
      });

      engine.write("M".repeat(matches));
      engine.end();

      expect(delivered).toBe(replacementLength * matches);
    });

    it("enqueues nothing for a call whose output is empty", () => {
      const { strategy } = mockSearchStrategy({
        chunk: [match("X", 0), match("Y", 1)],
        settled: [match("Z", 2)]
      });
      const { sink } = collectEngineSink();
      const enqueue = vi.spyOn(sink, "enqueue");
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement: ""
      });
      engine.start(sink);

      engine.write("XY");
      engine.end();

      expect(enqueue).not.toHaveBeenCalled();
    });

    it.each([
      {
        thrower: "a replacement function",
        replacement: (content: string) => {
          if (content === "2") throw new Error("boom");
          return "R";
        },
        expected: "xRy"
      },
      {
        thrower: "an iterable replacement",
        replacement: function* (content: string) {
          yield `${content}a`;
          if (content === "2") throw new Error("boom");
          yield `${content}b`;
        },
        expected: "x1a1by2a"
      }
    ])("still enqueues the output produced before $thrower throws", ({ replacement, expected }) => {
      const { strategy } = mockSearchStrategy({
        chunk: [nonMatch("x"), match("1", 1), nonMatch("y"), match("2", 3), nonMatch("z")]
      });
      const engine = new SerialTransformEngine({
        searchStrategy: strategy,
        replacement
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);

      expect(() => engine.write("x1y2z")).toThrow("boom");
      expect(chunks.join("")).toBe(expected);
    });
  });
});
