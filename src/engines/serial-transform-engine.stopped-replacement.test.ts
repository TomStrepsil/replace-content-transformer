import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import type { Utf8Bytes } from "./types.ts";
import {
  asyncIterable,
  collectEngineSink,
  mockSearchStrategyFactory,
  sinkKinds,
  textOfPieces,
  utf8
} from "../../test/utilities.ts";

import { outputOf, runEngineAsync } from "../../test/engines/serial-transform-engine-fixtures.ts";

describe("SerialTransformEngine", () => {
  describe("a replacement failing with stopReplacingSignal's reason once it aborts", () => {
    const aroundMatch = () =>
      mockSearchStrategyFactory<string>(
        { isMatch: false, content: "a" },
        { isMatch: true, content: "M", streamIndices: [1, 2] },
        { isMatch: false, content: "b" }
      );
    const bodyFailingOnAbort = (
      signal: AbortSignal,
      { produced = [] as Utf8Bytes[], reason = (): unknown => signal.reason } = {}
    ) =>
      new ReadableStream<Utf8Bytes>({
        start(controller) {
          for (const piece of produced) controller.enqueue(piece);
          signal.addEventListener("abort", () => controller.error(reason()), { once: true });
        }
      });

    it("ends a body that fails with an AbortError when the signal has no reason, as before browsers added AbortSignal.reason", async () => {
      const ac = new AbortController();
      Object.defineProperty(ac.signal, "reason", { value: undefined });
      const engine = new SerialTransformEngine({
        searchStrategy: aroundMatch(),
        replacement: async () =>
          bodyFailingOnAbort(ac.signal, {
            produced: [utf8("first")],
            reason: () => new DOMException("aborted", "AbortError")
          }),
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("aMb");
      await vi.waitFor(() => expect(chunks.join("")).toBe("afirst"));

      ac.abort();
      await written;
      await engine.end();

      expect(chunks.join("")).toBe("afirstb");
    });

    it.each([
      {
        replacementKind: "an iterable",
        replacementFor: (ac: AbortController) => (match: string) =>
          match === "M"
            ? ["R"]
            : (function* () {
                ac.abort();
                ac.signal.throwIfAborted();
                yield "never";
              })()
      },
      {
        replacementKind: "an iterable a Promise resolves to",
        replacementFor: (ac: AbortController) => async (match: string) =>
          match === "M"
            ? ["R"]
            : (function* () {
                ac.abort();
                ac.signal.throwIfAborted();
                yield "never";
              })()
      },
      {
        replacementKind: "an async iterable",
        replacementFor: (ac: AbortController) => (match: string) =>
          match === "M"
            ? asyncIterable("R")
            : (async function* () {
                ac.abort();
                ac.signal.throwIfAborted();
                yield "never";
              })()
      }
    ].flatMap((testCase) => sinkKinds.map((kind) => ({ ...testCase, ...kind }))))(
      "emits a later match verbatim when $replacementKind fails having produced nothing, after an earlier one produced output, for $sinkKind",
      async ({ replacementFor, acceptsBytes }) => {
        const ac = new AbortController();
        const engine = new SerialTransformEngine({
          searchStrategy: mockSearchStrategyFactory<string>(
            { isMatch: false, content: "a" },
            { isMatch: true, content: "M", streamIndices: [1, 2] },
            { isMatch: false, content: "b" },
            { isMatch: true, content: "N", streamIndices: [3, 4] },
            { isMatch: false, content: "c" }
          ),
          replacement: replacementFor(ac),
          stopReplacingSignal: ac.signal
        });

        expect(textOfPieces(await runEngineAsync(engine, ["aMbNc"], { acceptsBytes }))).toBe("aRbNc");
      }
    );

    it("still rejects with any other error the replacement fails with", async () => {
      const ac = new AbortController();
      const engine = new SerialTransformEngine({
        searchStrategy: aroundMatch(),
        replacement: async () => bodyFailingOnAbort(ac.signal, { reason: () => new Error("network") }),
        stopReplacingSignal: ac.signal
      });
      engine.start(collectEngineSink().sink);
      const written = engine.write("aMb");
      await setImmediate();

      ac.abort();

      await expect(written).rejects.toThrow("network");
    });

    it("still rejects with any other error when the signal has no reason, as before browsers added AbortSignal.reason", async () => {
      const ac = new AbortController();
      Object.defineProperty(ac.signal, "reason", { value: undefined });
      const engine = new SerialTransformEngine({
        searchStrategy: aroundMatch(),
        replacement: async () => bodyFailingOnAbort(ac.signal, { reason: () => new Error("network") }),
        stopReplacingSignal: ac.signal
      });
      engine.start(collectEngineSink().sink);
      const written = engine.write("aMb");
      await setImmediate();

      ac.abort();

      await expect(written).rejects.toThrow("network");
    });

    it.each<[string, () => string | Iterable<string> | AsyncIterable<string> | Promise<Iterable<string>>]>([
      ["a string", () => "R"],
      ["an iterable", () => ["R", "S"]],
      ["an iterable a Promise resolves to", async () => ["R", "S"]],
      ["an async iterable", () => asyncIterable("R", "S")]
    ])("rejects with the reason when the sink throws it on the output of %s", async (_, replacement) => {
      const ac = new AbortController();
      const reason = new Error("stop");
      const engine = new SerialTransformEngine({
        searchStrategy: aroundMatch(),
        replacement,
        stopReplacingSignal: ac.signal
      });
      engine.start({
        enqueue: (chunk: string) => {
          if (!chunk.includes("R")) return;
          ac.abort(reason);
          throw ac.signal.reason;
        },
        error: () => {}
      });

      await expect((async () => engine.write("aMb"))()).rejects.toBe(reason);
    });

    it("still rejects with an error whose cause chain loops back to itself without reaching the reason", async () => {
      const ac = new AbortController();
      const looping = new Error("network");
      looping.cause = new Error("retry failed", { cause: looping });
      const engine = new SerialTransformEngine({
        searchStrategy: aroundMatch(),
        replacement: async () => bodyFailingOnAbort(ac.signal, { reason: () => looping }),
        stopReplacingSignal: ac.signal
      });
      engine.start(collectEngineSink().sink);
      const written = engine.write("aMb");
      await setImmediate();

      ac.abort();

      await expect(written).rejects.toBe(looping);
    });

    describe("an iterable replacement that checks the signal between pieces", () => {
      const abortingOn = (ac: AbortController, seen: string, { acceptsBytes = false } = {}) => {
        const chunks: (string | Utf8Bytes)[] = [];
        const sink = {
          enqueue: (chunk: string | Utf8Bytes) => {
            chunks.push(chunk);
            if (textOfPieces(chunks).endsWith(seen)) ac.abort();
          },
          error: vi.fn(),
          acceptsBytes
        };
        return { sink, chunks };
      };
      const throwingOnceAborted = (signal: AbortSignal) =>
        function* () {
          yield "<";
          signal.throwIfAborted();
          yield ">";
        };

      it("ends it after what it produced when a sink aborts the signal on one of its pieces", () => {
        const ac = new AbortController();
        const engine = new SerialTransformEngine({
          searchStrategy: aroundMatch(),
          replacement: throwingOnceAborted(ac.signal),
          stopReplacingSignal: ac.signal
        });
        const { sink, chunks } = abortingOn(ac, "<");
        engine.start(sink);

        engine.write("aMb");
        engine.end();

        expect(chunks.join("")).toBe("a<b");
      });

      it.each(sinkKinds)("ends one a Promise resolves to after what it produced when $sinkKind aborts the signal on one of its pieces", async ({ acceptsBytes }) => {
        const ac = new AbortController();
        const generate = throwingOnceAborted(ac.signal);
        const engine = new SerialTransformEngine({
          searchStrategy: aroundMatch(),
          replacement: async () => generate(),
          stopReplacingSignal: ac.signal
        });
        const { sink, chunks } = abortingOn(ac, "<", { acceptsBytes });
        engine.start(sink);

        await engine.write("aMb");
        await engine.end();

        expect(textOfPieces(chunks)).toBe("a<b");
      });

      it.each([
        {
          replacementKind: "a generator",
          replacementFor: (ac: AbortController) =>
            function* () {
              ac.abort();
              ac.signal.throwIfAborted();
              yield "R";
            }
        },
        {
          replacementKind: "a function",
          replacementFor: (ac: AbortController) => () => {
            ac.abort();
            return ac.signal.throwIfAborted() ?? "R";
          }
        }
      ])("emits the match verbatim when $replacementKind aborts the signal and throws its reason before producing anything", ({ replacementFor }) => {
        const ac = new AbortController();
        const engine = new SerialTransformEngine({
          searchStrategy: aroundMatch(),
          replacement: replacementFor(ac),
          stopReplacingSignal: ac.signal
        });

        expect(outputOf(engine, ["aMb"])).toBe("aMb");
      });
    });

    it("still rejects with undefined, the reason of a signal that has not aborted", async () => {
      const engine = new SerialTransformEngine({
        searchStrategy: aroundMatch(),
        replacement: () => Promise.reject<string>(undefined),
        stopReplacingSignal: new AbortController().signal
      });
      engine.start(collectEngineSink().sink);

      await expect(engine.write("aMb")).rejects.toBeUndefined();
    });
  });
});
