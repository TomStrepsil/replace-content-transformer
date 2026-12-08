import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { nested } from "./nested.ts";
import {
  asyncIterable,
  collectEngineSink,
  stalledBodyAbortedBy
} from "../../../test/utilities.ts";

import { never, braceStrategy, rejectingOnAbort } from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

describe("LookaheadTransformEngine", () => {
  describe("replacement signal", () => {
    const withAndWithoutAbandonPendingSignal = [
      { options: "", abandonPendingSignal: () => undefined },
      { options: ", with abandonPendingSignal", abandonPendingSignal: () => new AbortController().signal }
    ];

    it.each(withAndWithoutAbandonPendingSignal)(
      "aborts a replacement's signal when the engine is cancelled, even part way through emitting its body, and end() resolves once the body errors with the reason$options",
      async ({ abandonPendingSignal }) => {
        const signals: AbortSignal[] = [];
        const { sink, chunks } = collectEngineSink({ acceptsBytes: true });
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          abandonPendingSignal: abandonPendingSignal(),
          replacement: async (_match, { signal }) => {
            signals.push(signal);
            return stalledBodyAbortedBy(signal, "first");
          }
        });
        engine.start(sink);
        await engine.write("{{x}}");
        await vi.waitFor(() => expect(chunks).toHaveLength(1));

        engine.cancel();

        expect(signals.map((signal) => signal.aborted)).toEqual([true]);
        await expect(engine.end()).resolves.toBeUndefined();
      }
    );

    it.each(withAndWithoutAbandonPendingSignal)(
      "aborts the signal of a replacement not yet settled when the engine is cancelled, and end() resolves when it rejects with the reason$options",
      async ({ abandonPendingSignal }) => {
        let signal!: AbortSignal;
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          abandonPendingSignal: abandonPendingSignal(),
          replacement: (_match, context) => {
            signal = context.signal;
            return rejectingOnAbort(context.signal);
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{x}}");

        engine.cancel();

        expect(signal.aborted).toBe(true);
        await expect(engine.end()).resolves.toBeUndefined();
      }
    );

    it.each(withAndWithoutAbandonPendingSignal)(
      "leaves the signal unaborted when stopReplacingSignal aborts$options",
      async ({ abandonPendingSignal }) => {
        const stop = new AbortController();
        let signal!: AbortSignal;
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          stopReplacingSignal: stop.signal,
          abandonPendingSignal: abandonPendingSignal(),
          replacement: async (_match, context) => {
            signal = context.signal;
            stop.abort();
            return asyncIterable("R");
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{x}}");
        await engine.end();

        expect(signal.aborted).toBe(false);
      }
    );

    it.each([
      { kind: "a replacement", pending: rejectingOnAbort },
      { kind: "a nested() replacement", pending: async () => nested(asyncIterable("N")) }
    ])(
      "aborts the signal of $kind abandoned by abandonPendingSignal before its output began, and not the one whose output is being emitted",
      async ({ pending }) => {
        const abandonController = new AbortController();
        const signals: Record<string, AbortSignal> = {};
        const firstStarted = Promise.withResolvers<void>();
        const finishFirst = Promise.withResolvers<void>();
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          abandonPendingSignal: abandonController.signal,
          replacement: async (match, { signal }) => {
            signals[match] = signal;
            if (match === "pending") return pending(signal);
            return (async function* () {
              yield "A";
              firstStarted.resolve();
              await finishFirst.promise;
              yield "B";
            })();
          }
        });
        engine.start(collectEngineSink().sink);
        await engine.write("{{streaming}}{{pending}}");
        await firstStarted.promise;
        await setImmediate();

        abandonController.abort();
        finishFirst.resolve();
        await engine.end();

        expect(signals.pending.aborted).toBe(true);
        expect(signals.streaming.aborted).toBe(false);
      }
    );

    it("passes a signal already aborted when first read after abandonPendingSignal abandons the replacement", async () => {
      const abandonController = new AbortController();
      const gate = Promise.withResolvers<void>();
      let abortedWhenRead: boolean | undefined;
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: abandonController.signal,
        replacement: async (_match, context) => {
          await gate.promise;
          abortedWhenRead = context.signal.aborted;
          return asyncIterable("R");
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{x}}");

      abandonController.abort();
      gate.resolve();
      await engine.end();

      expect(abortedWhenRead).toBe(true);
    });

    it.each(withAndWithoutAbandonPendingSignal)(
      "aborts the signal of a nested() replacement when the engine is cancelled while its source is still being read, and end() resolves$options",
      async ({ abandonPendingSignal }) => {
        let signal!: AbortSignal;
        const { sink, chunks } = collectEngineSink();
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          abandonPendingSignal: abandonPendingSignal(),
          replacement: async (_match, context) => {
            signal = context.signal;
            return nested(stalledBodyAbortedBy(context.signal, "first"));
          }
        });
        engine.start(sink);
        await engine.write("{{x}}");
        await vi.waitFor(() => expect(chunks.join("")).toBe("first"));

        engine.cancel();

        expect(signal.aborted).toBe(true);
        await expect(engine.end()).resolves.toBeUndefined();
      }
    );

    it("aborts the signal of a replacement in nested() content when the engine is cancelled part way through emitting its body, and end() resolves", async () => {
      let innerSignal!: AbortSignal;
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (match, context) => {
          if (match === "outer") return nested(asyncIterable("{{inner}}"));
          innerSignal = context.signal;
          return stalledBodyAbortedBy(context.signal, "first");
        }
      });
      engine.start(sink);
      await engine.write("{{outer}}");
      await vi.waitFor(() => expect(chunks.join("")).toBe("first"));

      engine.cancel();

      expect(innerSignal.aborted).toBe(true);
      await expect(engine.end()).resolves.toBeUndefined();
    });

    it("leaves the signal of a nested() replacement unaborted when abandonPendingSignal aborts while its source is being read, and reads the source to its end", async () => {
      const abandonController = new AbortController();
      const sourceStarted = Promise.withResolvers<void>();
      const finishSource = Promise.withResolvers<void>();
      let signal!: AbortSignal;
      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: abandonController.signal,
        replacement: async (_match, context) => {
          signal = context.signal;
          return nested(
            (async function* () {
              yield "first ";
              sourceStarted.resolve();
              await finishSource.promise;
              yield "rest";
            })()
          );
        }
      });
      engine.start(sink);
      await engine.write("{{x}}");
      await sourceStarted.promise;

      abandonController.abort();
      finishSource.resolve();
      await engine.end();

      expect(signal.aborted).toBe(false);
      expect(chunks.join("")).toBe("first rest");
    });

    it("leaves the signal of a nested() replacement unaborted when the engine is cancelled after its source was read to its end, while a replacement in its content is still pending, with abandonPendingSignal", async () => {
      let signal!: AbortSignal;
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        abandonPendingSignal: new AbortController().signal,
        replacement: async (match, context) => {
          if (match === "outer") {
            signal = context.signal;
            return nested(asyncIterable("N{{inner}}"));
          }
          return never();
        }
      });
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("{{outer}}");
      await vi.waitFor(() => expect(chunks.join("")).toBe("N"));

      engine.cancel();

      expect(signal.aborted).toBe(false);
    });

    it("passes every replacement the same signal without abandonPendingSignal", async () => {
      const signals: AbortSignal[] = [];
      const engine = new LookaheadTransformEngine({
        searchStrategy: braceStrategy(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (_match, { signal }) => {
          signals.push(signal);
          return asyncIterable("R");
        }
      });
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}");
      await engine.end();

      expect(signals).toHaveLength(2);
      expect(signals[0]).toBe(signals[1]);
    });

    it.each(withAndWithoutAbandonPendingSignal)(
      "combines no signals for a replacement that reads its signal$options, so none are left depending on the engine's own",
      async ({ abandonPendingSignal }) => {
        const engine = new LookaheadTransformEngine({
          searchStrategy: braceStrategy(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          abandonPendingSignal: abandonPendingSignal(),
          replacement: async (_match, { signal }) => asyncIterable(String(signal.aborted))
        });
        const combine = vi.spyOn(AbortSignal, "any");
        try {
          engine.start(collectEngineSink().sink);
          await engine.write("{{a}}{{b}}");
          await engine.end();

          expect(combine).not.toHaveBeenCalled();
        } finally {
          combine.mockRestore();
        }
      }
    );
  });
});
