import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine, type LookaheadReplacementFn } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { nested } from "./nested.ts";
import type { Utf8Bytes } from "../types.ts";
import {
  asyncIterable,
  collectEngineSink,
  unhandledRejectionsDuring,
  utf8
} from "../../../test/utilities.ts";
import { StringAnchorSearchStrategy } from "../../search-strategies/index.ts";

import { heldSlotCounter, braceStrategy, runEngine } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("a replacement failing with stopReplacingSignal's reason once it aborts", () => {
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
    const engineReplacingWith = (
      ac: AbortController,
      replacement: LookaheadReplacementFn<string>
    ) =>
      new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement,
        concurrencyStrategy: new SemaphoreStrategy(2),
        stopReplacingSignal: ac.signal
      });

    it.each<[string, LookaheadReplacementFn<string>]>([
      ["an async iterable", async () => asyncIterable("R", "S")],
      ["a nested() replacement", async () => nested(asyncIterable("R", "S"))]
    ])("rejects with the reason when the sink throws it on the output of %s", async (_, replacement) => {
      const ac = new AbortController();
      const reason = new Error("stop");
      const engine = engineReplacingWith(ac, replacement);
      engine.start({
        enqueue: (chunk: string) => {
          if (!chunk.includes("R")) return;
          ac.abort(reason);
          throw ac.signal.reason;
        },
        error: () => {}
      });
      await engine.write("a{{x}}b");

      await expect(engine.end()).rejects.toBe(reason);
    });

    it("releases the concurrency permit of an async iterable whose [Symbol.asyncIterator]() fails with the reason", async () => {
      const ac = new AbortController();
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(2);
      let earlier!: ReadableStreamDefaultController<string>;
      const failingOnceAborted: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => {
          ac.signal.throwIfAborted();
          return asyncIterable("X")[Symbol.asyncIterator]();
        }
      };
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async (match) =>
          match === "w"
            ? new ReadableStream<string>({ start: (controller) => void (earlier = controller) })
            : failingOnceAborted,
        concurrencyStrategy,
        stopReplacingSignal: ac.signal
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{w}}a{{x}}");
      await setImmediate();

      ac.abort();
      earlier.enqueue("W");
      earlier.close();
      await engine.end();

      expect(held()).toBe(0);
    });

    it("releases the concurrency permit of a ReadableStream that fails part way with the reason", async () => {
      const ac = new AbortController();
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: async () => bodyFailingOnAbort(ac.signal, { produced: [utf8("first")] }),
        concurrencyStrategy,
        stopReplacingSignal: ac.signal
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("a{{x}}b");
      await vi.waitFor(() => expect(chunks.join("")).toBe("afirst"));

      ac.abort();
      await engine.end();

      expect(held()).toBe(0);
    });

    it("releases the concurrency permit of a replacement whose Promise rejects", async () => {
      const ac = new AbortController();
      const { strategy: concurrencyStrategy, held } = heldSlotCounter(1);
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        replacement: () =>
          new Promise<AsyncIterable<string>>((_, reject) =>
            ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true })
          ),
        concurrencyStrategy,
        stopReplacingSignal: ac.signal
      });
      engine.start(collectEngineSink().sink);
      await engine.write("a{{x}}b");
      await setImmediate();

      ac.abort();
      await engine.end();

      expect(held()).toBe(0);
    });

    it("emits a later match verbatim when its body fails having produced nothing, after an earlier body produced output", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async (match) =>
        match === "x" ? asyncIterable("R") : bodyFailingOnAbort(ac.signal)
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("a{{x}}b{{y}}c");
      await vi.waitFor(() => expect(chunks.join("")).toBe("aRb"));

      ac.abort();
      await engine.end();

      expect(chunks.join("")).toBe("aRb{{y}}c");
    });

    it("emits each match verbatim when two bodies already called fail having produced nothing", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () => bodyFailingOnAbort(ac.signal));
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("a{{x}}b{{y}}c");
      await setImmediate();

      ac.abort();
      await engine.end();

      expect(chunks.join("")).toBe("a{{x}}b{{y}}c");
    });

    it("leaves no rejection unhandled when a later replacement rejects while an earlier one is still being read", async () => {
      const ac = new AbortController();
      const { sink } = collectEngineSink();
      const unhandled = await unhandledRejectionsDuring(async () => {
        const engine = engineReplacingWith(ac, (match) =>
          match === "x"
            ? Promise.resolve(
                (async function* () {
                  yield "first";
                  await setImmediate();
                  await setImmediate();
                  yield "-more";
                })()
              )
            : new Promise<AsyncIterable<string>>((_, reject) =>
                ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true })
              )
        );
        engine.start(sink);
        await engine.write("a{{x}}b{{y}}c");

        ac.abort();
        await engine.end();
      });

      expect(unhandled).toEqual([]);
    });

    it("still errors the stream with any other error the replacement fails with", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        bodyFailingOnAbort(ac.signal, { reason: () => new Error("network") })
      );
      const error = vi.fn();
      engine.start({ enqueue: () => {}, error });
      await engine.write("a{{x}}b");
      await setImmediate();

      ac.abort();
      await engine.end().catch(() => {});

      expect(error).toHaveBeenCalledExactlyOnceWith(new Error("network"));
    });

    describe("from a nested() source", () => {
      const untilAbortedBy = (signal: AbortSignal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      const anchoredEngine = (ac: AbortController, replacement: LookaheadReplacementFn<string>) =>
        new LookaheadTransformEngine({
          searchStrategy: new StringAnchorSearchStrategy(["{{", "}}"]),
          replacement,
          concurrencyStrategy: new SemaphoreStrategy(4),
          stopReplacingSignal: ac.signal
        });

      it("ends the child engine, which emits the text already written to it, the partial match it holds and the output of replacements already called", async () => {
        const ac = new AbortController();
        const inner = Promise.withResolvers<AsyncIterable<string>>();
        const innerCalled = Promise.withResolvers<void>();
        const engine = anchoredEngine(ac, async (match) => {
          if (match === "{{y}}") {
            innerCalled.resolve();
            return inner.promise;
          }
          return nested(
            (async function* () {
              yield "hello {{y}} tail {";
              await untilAbortedBy(ac.signal);
              ac.signal.throwIfAborted();
            })()
          );
        });
        const { sink, chunks } = collectEngineSink();
        engine.start(sink);
        await engine.write("a{{x}}b");
        await innerCalled.promise;

        ac.abort();
        inner.resolve(asyncIterable("INNER"));
        await engine.end();

        expect(chunks.join("")).toBe("ahello INNER tail {b");
      });

      it("emits nothing in place of a source that ends without producing anything and without failing", async () => {
        const ac = new AbortController();
        const engine = anchoredEngine(ac, async () => nested(asyncIterable()));
        const { sink, chunks } = collectEngineSink();

        await runEngine(engine, sink, ["a{{x}}b"]);

        expect(chunks.join("")).toBe("ab");
      });

      it("emits the match verbatim when the source fails before producing anything", async () => {
        const ac = new AbortController();
        const engine = anchoredEngine(ac, async () => nested(bodyFailingOnAbort(ac.signal)));
        const { sink, chunks } = collectEngineSink();
        engine.start(sink);
        await engine.write("a{{x}}b");
        await setImmediate();

        ac.abort();
        await engine.end();

        expect(chunks.join("")).toBe("a{{x}}b");
      });

      it("still errors the stream with any other error the source fails with", async () => {
        const ac = new AbortController();
        const engine = anchoredEngine(ac, async () =>
          nested(bodyFailingOnAbort(ac.signal, { produced: [utf8("first")], reason: () => new Error("network") }))
        );
        const error = vi.fn();
        engine.start({ enqueue: () => {}, error });
        await engine.write("a{{x}}b");
        await setImmediate();

        ac.abort();
        await engine.end().catch(() => {});

        expect(error).toHaveBeenCalledExactlyOnceWith(new Error("network"));
      });
    });
  });
});
