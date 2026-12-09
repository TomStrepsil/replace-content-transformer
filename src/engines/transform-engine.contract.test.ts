import { describe, it, expect, vi } from "vitest";
import { setImmediate } from "node:timers/promises";
import { SerialTransformEngine } from "./serial-transform-engine.ts";
import { LookaheadTransformEngine } from "./lookahead-transform-engine/engine.ts";
import { SemaphoreStrategy } from "./lookahead-transform-engine/concurrency-strategy/semaphore-strategy.ts";
import { StringAnchorSearchStrategy } from "../search-strategies/index.ts";
import type { SearchStrategy } from "../search-strategies/types.ts";
import type { EngineSink, ReplacementContext, TransformEngine, Utf8Bytes } from "./types.ts";
import {
  abortErrorCausedBy,
  asyncIterable,
  asyncIteratorShapes,
  collectEngineSink,
  mockSearchStrategyFactory,
  sinkKinds,
  textOfPieces,
  unhandledRejectionsDuring,
  utf8
} from "../../test/utilities.ts";

type AsyncReplacement = (
  match: string,
  context: ReplacementContext
) => Promise<AsyncIterable<string | Utf8Bytes>>;

interface ContractOptions {
  replacement: AsyncReplacement;
  searchStrategy?: SearchStrategy<object, string>;
  stopReplacingSignal?: AbortSignal;
}

type CancellableEngine = TransformEngine & { cancel(): void };

const anchorPair = () => new StringAnchorSearchStrategy(["{{", "}}"]);

const enginesUnderContract: { name: string; create(options: ContractOptions): CancellableEngine }[] = [
  {
    name: "SerialTransformEngine",
    create: ({ searchStrategy = anchorPair(), replacement, stopReplacingSignal }) =>
      new SerialTransformEngine({ searchStrategy, replacement, stopReplacingSignal })
  },
  {
    name: "LookaheadTransformEngine",
    create: ({ searchStrategy = anchorPair(), replacement, stopReplacingSignal }) =>
      new LookaheadTransformEngine({
        searchStrategy,
        replacement,
        stopReplacingSignal,
        concurrencyStrategy: new SemaphoreStrategy(2)
      })
  }
];

async function runEngine(engine: TransformEngine, sink: EngineSink, inputs: string[]): Promise<void> {
  engine.start(sink);
  for (const input of inputs) await engine.write(input);
  await engine.end();
}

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

describe.each(enginesUnderContract)("$name", ({ create }) => {
  describe("asynchronous replacement", () => {
    it.each(asyncIteratorShapes)(
      "takes once the async iterator of a replacement whose [Symbol.asyncIterator]() $shape, and reads it to its end",
      async ({ of }) => {
        const { iterable, taken } = of(["R", "S"]);
        const { sink, chunks } = collectEngineSink();
        const engine = create({ replacement: async () => iterable });

        await runEngine(engine, sink, ["a{{x}}b"]);

        expect({ output: chunks.join(""), taken: taken() }).toEqual({ output: "aRSb", taken: 1 });
      }
    );
  });

  describe("stopReplacingSignal", () => {
    it("passes chunk through without calling replacement when already aborted", async () => {
      const replacement = vi.fn(async () => asyncIterable("R"));
      const ac = new AbortController();
      ac.abort();
      const { sink, chunks } = collectEngineSink();
      const engine = create({ replacement, stopReplacingSignal: ac.signal });

      await runEngine(engine, sink, ["{{x}}"]);

      expect(chunks.join("")).toBe("{{x}}");
      expect(replacement).not.toHaveBeenCalled();
    });

    it("flushes rather than settles what a strategy holds when the signal aborted before end()", async () => {
      const ac = new AbortController();
      const strategy = mockSearchStrategyFactory<string>(
        { isMatch: true, content: "x", streamIndices: [0, 1] },
        { isMatch: false, content: " " }
      );
      strategy.settle = vi.fn();
      strategy.flush.mockReturnValueOnce("HELD").mockReturnValue("");
      const { sink, chunks } = collectEngineSink();
      const engine = create({
        searchStrategy: strategy,
        replacement: async () => asyncIterable("R"),
        stopReplacingSignal: ac.signal
      });
      engine.start(sink);

      await engine.write("chunk");
      ac.abort();
      await engine.end();

      expect(chunks.join("")).toBe("R HELD");
      expect(strategy.settle).not.toHaveBeenCalled();
    });
  });

  describe("a replacement failing with stopReplacingSignal's reason once it aborts", () => {
    const engineReplacingWith = (ac: AbortController, replacement: AsyncReplacement) =>
      create({ replacement, stopReplacingSignal: ac.signal });

    it("ends a body that fails part way through, after what it produced, and passes the rest of the stream through", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () => bodyFailingOnAbort(ac.signal, { produced: [utf8("first")] }));
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await vi.waitFor(() => expect(chunks.join("")).toBe("afirst"));

      ac.abort();
      await written;
      await engine.write("next");
      await engine.end();

      expect(chunks.join("")).toBe("afirstbnext");
    });

    it("emits the match verbatim when the replacement's Promise rejects", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(
        ac,
        () =>
          new Promise<AsyncIterable<string>>((_, reject) =>
            ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true })
          )
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");

      ac.abort();
      await written;
      await engine.end();

      expect(chunks.join("")).toBe("a{{x}}b");
    });

    it.each(
      [
        { produced: "nothing", pieces: [] },
        { produced: "only a zero-length piece", pieces: [new Uint8Array(0)] },
        { produced: "only a byte order mark, which is dropped", pieces: [utf8("﻿")] }
      ].flatMap((testCase) => sinkKinds.map((kind) => ({ ...testCase, ...kind })))
    )(
      "emits the match verbatim when its body fails having produced $produced, for $sinkKind",
      async ({ pieces, acceptsBytes }) => {
        const ac = new AbortController();
        const engine = engineReplacingWith(ac, async () => bodyFailingOnAbort(ac.signal, { produced: pieces }));
        const { sink, chunks } = collectEngineSink({ acceptsBytes });
        engine.start(sink);
        const written = engine.write("a{{x}}b");
        await setImmediate();

        ac.abort();
        await written;
        await engine.end();

        expect(textOfPieces(chunks)).toBe("a{{x}}b");
      }
    );

    it("emits the match verbatim when an async iterable fails having yielded only an empty string", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        (async function* () {
          yield "";
          ac.abort();
          ac.signal.throwIfAborted();
        })()
      );
      const { sink, chunks } = collectEngineSink();

      await runEngine(engine, sink, ["a{{x}}b"]);

      expect(chunks.join("")).toBe("a{{x}}b");
    });

    it("emits the match verbatim when a body fails with a reason of NaN having produced nothing", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () => bodyFailingOnAbort(ac.signal));
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await setImmediate();

      ac.abort(NaN);
      await written;
      await engine.end();

      expect(textOfPieces(chunks)).toBe("a{{x}}b");
    });

    it("ends a body that fails with an AbortError whose cause is the reason, as Node's stream and http APIs do", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        bodyFailingOnAbort(ac.signal, {
          produced: [utf8("first")],
          reason: () => abortErrorCausedBy(ac.signal.reason)
        })
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await vi.waitFor(() => expect(chunks.join("")).toBe("afirst"));

      ac.abort();
      await written;
      await engine.end();

      expect(chunks.join("")).toBe("afirstb");
    });

    it.each<[string, (reason: unknown) => unknown]>([
      ["an AbortError other than the reason, as browsers' fetch bodies do", () => new DOMException("aborted", "AbortError")],
      ["an error whose cause is the reason", (reason) => new Error("fragment failed", { cause: reason })]
    ])("ends a body that fails with %s", async (_, failure) => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        bodyFailingOnAbort(ac.signal, { produced: [utf8("first")], reason: () => failure(ac.signal.reason) })
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await vi.waitFor(() => expect(chunks.join("")).toBe("afirst"));

      ac.abort(new Error("enough"));
      await written;
      await engine.end();

      expect(chunks.join("")).toBe("afirstb");
    });

    it("ends a body that fails with an error wrapping an AbortError whose cause is the reason", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        bodyFailingOnAbort(ac.signal, {
          produced: [utf8("first")],
          reason: () => new Error("fragment failed", { cause: abortErrorCausedBy(ac.signal.reason) })
        })
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await vi.waitFor(() => expect(chunks.join("")).toBe("afirst"));

      ac.abort();
      await written;
      await engine.end();

      expect(chunks.join("")).toBe("afirstb");
    });

    it("emits U+FFFD for an incomplete character a body produced before failing", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        bodyFailingOnAbort(ac.signal, { produced: [utf8("€").subarray(0, 1)] })
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await setImmediate();

      ac.abort();
      await written;
      await engine.end();

      expect(chunks.join("")).toBe("a�b");
    });

    it("enqueues nothing more once cancelled, when its body then fails with the reason", async () => {
      const ac = new AbortController();
      const engine = engineReplacingWith(ac, async () =>
        bodyFailingOnAbort(ac.signal, { produced: [utf8("€").subarray(0, 1)] })
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      const written = engine.write("a{{x}}b");
      await setImmediate();

      engine.cancel();
      ac.abort();
      await written;
      await setImmediate();

      expect(chunks.join("")).toBe("a");
    });
  });

  describe("cancel()", () => {
    it("cancels a ReadableStream, such as a stalled fetch body, whose read is pending when cancel() lands", async () => {
      const cancel = vi.fn();
      const engine = create({ replacement: async () => new ReadableStream<string>({ cancel }) });
      engine.start(collectEngineSink().sink);

      const written = engine.write("{{x}}");
      await setImmediate();
      engine.cancel();
      await written;
      await engine.end();

      expect(cancel).toHaveBeenCalledOnce();
    });

    it("leaves nothing unhandled when a ReadableStream whose read is pending fails to cancel", async () => {
      const engine = create({
        replacement: async () =>
          new ReadableStream<string>({
            cancel: () => {
              throw new Error("cancel failed");
            }
          })
      });
      engine.start(collectEngineSink().sink);

      const unhandled = await unhandledRejectionsDuring(async () => {
        const written = engine.write("{{x}}");
        await setImmediate();
        engine.cancel();
        await written;
        await engine.end();
      });

      expect(unhandled).toEqual([]);
    });
  });

  describe("byte replacements", () => {
    it("enqueues nothing once a sink that accepts bytes cancels it on receiving the U+FFFD that ends a run of bytes before a string piece", async () => {
      const afterCancel: (string | Utf8Bytes)[] = [];
      let cancelled = false;
      const engine = create({ replacement: async () => asyncIterable<string | Utf8Bytes>(Uint8Array.of(0xe2), "x") });

      await runEngine(
        engine,
        {
          enqueue: (chunk: string | Utf8Bytes) => {
            if (cancelled) afterCancel.push(chunk);
            else if (typeof chunk === "string" && chunk.includes("�")) {
              cancelled = true;
              engine.cancel();
            }
          },
          error: () => {},
          acceptsBytes: true
        },
        ["<{{x}}>"]
      );

      expect(cancelled).toBe(true);
      expect(afterCancel).toEqual([]);
    });
  });

  describe("replacement signal", () => {
    it("passes a context whose signal is kept when the context is spread", async () => {
      let spread: { signal?: AbortSignal } = {};
      const engine = create({
        replacement: async (_match, context) => {
          spread = { ...context };
          return asyncIterable("R");
        }
      });

      await runEngine(engine, collectEngineSink().sink, ["{{x}}"]);

      expect(spread.signal).toBeInstanceOf(AbortSignal);
    });
  });
});
