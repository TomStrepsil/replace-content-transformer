import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { text } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { ReplaceContentTransform } from "./node/transform.js";
import { LookaheadTransformEngine, SemaphoreStrategy, SerialTransformEngine, nested } from "../engines/index.js";
import { StringAnchorSearchStrategy } from "../search-strategies/index.js";
import type { TransformEngine, Utf8Bytes } from "../engines/types.js";
import {
  asyncIterable,
  byteReplacementEngines,
  guardedEngines,
  largeReplacementEngines,
  largeReplacementFor,
  lookaheadFailure,
  lookaheadFailures,
  reusingOneBuffer,
  stalledStreamReplacementEngines,
  textOfPieces,
  throwing,
  unhandledRejectionsDuring,
  utf8
} from "../../test/utilities.js";
import {
  byteStreamOf,
  byteStreamWebAdapter,
  byteWebAdapter,
  midCharacterSplits,
  textStreamWebAdapter,
  textWebAdapter,
  unendedByteStreamOf,
  type WebAdapterFamily,
  type WebChunk
} from "../../test/web-adapters.js";
import { everyTwoWaySplit } from "../../test/splits.js";

interface StreamAdapterUnderContract {
  adapter: string;
  outputOf(engine: TransformEngine, chunks: string[]): Promise<string>;
  piecesOf(engine: TransformEngine, chunks: string[]): Promise<string>;
  failureWhileOpen(engine: TransformEngine, chunks: string[]): Promise<unknown>;
  readContinuously(engine: TransformEngine): { write(chunk: string): void; stop(): Promise<void> };
}

interface PacedStreamAdapterUnderContract {
  adapter: string;
  unread(engine: TransformEngine, chunks: string[]): { readToEnd(): Promise<string> };
  unreadWithRoomForOneChunk(engine: TransformEngine, chunk: string): void;
}

interface ByteLimitedStreamAdapterUnderContract {
  adapter: string;
  unreadWithRoomForBytes(engine: TransformEngine, input: string, byteLength: number): void;
}

const sourceOf = (chunks: string[]) => Readable.from(chunks, { objectMode: true });

const unfinishedReadableOf = (chunks: string[]) => {
  const readable = new Readable({ read() {} });
  for (const chunk of chunks) readable.push(chunk);
  return readable;
};

const nodeAdapter: StreamAdapterUnderContract & PacedStreamAdapterUnderContract & ByteLimitedStreamAdapterUnderContract = {
  adapter: "ReplaceContentTransform",
  outputOf: (engine, chunks) => text(sourceOf(chunks).pipe(new ReplaceContentTransform(engine))),
  piecesOf: async (engine, chunks) => textOfPieces(await sourceOf(chunks).pipe(new ReplaceContentTransform(engine)).toArray()),
  failureWhileOpen: (engine, chunks) => {
    const transform = new ReplaceContentTransform(engine);
    unfinishedReadableOf(chunks).pipe(transform);
    return finished(transform).catch((error: unknown) => error);
  },
  readContinuously(engine) {
    const transform = new ReplaceContentTransform(engine);
    transform.resume();
    return {
      write: (chunk) => void transform.write(chunk),
      stop: async () => void transform.destroy()
    };
  },
  unread(engine, chunks) {
    const transform = new ReplaceContentTransform(engine);
    for (const chunk of chunks) transform.write(chunk);
    return {
      readToEnd: async () => {
        transform.end();
        await setImmediate();
        return text(transform);
      }
    };
  },
  unreadWithRoomForOneChunk(engine, chunk) {
    new ReplaceContentTransform(engine, { readableObjectMode: true, readableHighWaterMark: 1 }).write(chunk);
  },
  unreadWithRoomForBytes(engine, input, byteLength) {
    new ReplaceContentTransform(engine, { readableHighWaterMark: byteLength }).write(utf8(input));
  }
};

function webAdapter<Chunk extends WebChunk>(family: WebAdapterFamily<Chunk>): StreamAdapterUnderContract & PacedStreamAdapterUnderContract {
  const transformed = (engine: TransformEngine, chunks: string[]) =>
    family.fromBytes(byteStreamOf(chunks.map(utf8))).pipeThrough(family.stream(engine));
  return {
    adapter: family.adapter,
    outputOf: (engine, chunks) => text(transformed(engine, chunks)),
    piecesOf: async (engine, chunks) => textOfPieces(await Array.fromAsync<string | Utf8Bytes>(transformed(engine, chunks))),
    failureWhileOpen: (engine, chunks) =>
      text(family.fromBytes(unendedByteStreamOf(chunks.map(utf8))).pipeThrough(family.stream(engine))).catch(
        (error: unknown) => error
      ),
    readContinuously(engine) {
      const stream = family.stream(engine);
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      void (async () => {
        while (!(await reader.read()).done);
      })();
      return {
        write: (chunk) => void writer.write(family.chunkOf(chunk)).catch(() => {}),
        stop: () => reader.cancel()
      };
    },
    unread(engine, chunks) {
      const readable = transformed(engine, chunks);
      return { readToEnd: () => text(readable) };
    },
    unreadWithRoomForOneChunk(engine, chunk) {
      const pair = family.stream(engine, undefined, new CountQueuingStrategy({ highWaterMark: 1 }));
      void pair.writable.getWriter().write(family.chunkOf(chunk)).catch(() => {});
    }
  };
}

const replaceContentStream = webAdapter(byteStreamWebAdapter);

const streamAdaptersUnderContract: StreamAdapterUnderContract[] = [
  nodeAdapter,
  webAdapter(byteWebAdapter),
  webAdapter(textWebAdapter),
  replaceContentStream,
  webAdapter(textStreamWebAdapter)
];

const pacedStreamAdaptersUnderContract: PacedStreamAdapterUnderContract[] = [
  nodeAdapter,
  replaceContentStream,
  webAdapter(textStreamWebAdapter)
];

const byteLimitedStreamAdaptersUnderContract: ByteLimitedStreamAdapterUnderContract[] = [
  nodeAdapter,
  {
    adapter: byteStreamWebAdapter.adapter,
    unreadWithRoomForBytes(engine, input, byteLength) {
      const pair = byteStreamWebAdapter.stream(engine, undefined, new ByteLengthQueuingStrategy({ highWaterMark: byteLength }));
      void pair.writable.getWriter().write(utf8(input)).catch(() => {});
    }
  }
];

const anchors = () => new StringAnchorSearchStrategy(["{{", "}}"]);

const recordingReads = (piecesRead: string[]) => async () =>
  (async function* () {
    piecesRead.push("p");
    yield "p";
  })();

describe.each(streamAdaptersUnderContract)("$adapter", ({ outputOf, piecesOf, failureWhileOpen, readContinuously }) => {
  describe.each(byteReplacementEngines)("+ $engine, with replacements that return bytes", ({ create }) => {
    it.each(midCharacterSplits())(
      "replaces a match with a fragment's bytes, wherever its chunks split a 2-, 3- or 4-byte character (at byte $splitAt)",
      async ({ chunks }) => {
        await expect(outputOf(create(async () => asyncIterable(...chunks)), ["a{{x}}b"])).resolves.toBe("a£€😀b");
      }
    );

    it.each([
      {
        bytes: "a character a fragment leaves incomplete, rather than completing it with the next fragment's bytes",
        input: "a{{x}}{{y}}b",
        output: "a��b"
      },
      { bytes: "malformed bytes in a fragment", input: "a{{z}}b", output: "a<�>b" }
    ])("emits $bytes as U+FFFD", async ({ input, output }) => {
      const fragments: Record<string, Utf8Bytes> = {
        "{{x}}": Uint8Array.of(0xe2, 0x82),
        "{{y}}": Uint8Array.of(0xac),
        "{{z}}": Uint8Array.of(0x3c, 0xff, 0x3e)
      };

      await expect(piecesOf(create(async (match) => asyncIterable(fragments[match])), [input])).resolves.toBe(output);
    });

    it("emits each piece of a fragment that reuses its buffer for the next piece as it was", async () => {
      await expect(outputOf(create(async () => reusingOneBuffer("1", "2")), ["a{{x}}b"])).resolves.toBe("a12b");
    });
  });

  describe("+ LookaheadTransformEngine, with nested() replacements that return bytes", () => {
    it("emits each piece of a replacement within nested() content that reuses its buffer for the next piece as it was", async () => {
      const engine = new LookaheadTransformEngine({
        searchStrategy: anchors(),
        concurrencyStrategy: new SemaphoreStrategy(4),
        replacement: async (match) =>
          match === "{{outer}}" ? nested(asyncIterable("<{{leaf}}>")) : reusingOneBuffer("1", "2")
      });

      await expect(outputOf(engine, ["{{outer}}"])).resolves.toBe("<12>");
    });
  });

  describe.each(guardedEngines)("+ $engine + StringAnchorSearchStrategy, with an onGuardExceeded callback", ({ earlierMatchOnceStopped, create }) => {
    it("passes the text it releases, and the rest of the stream from the same write() on, through verbatim once the callback aborts the stopReplacingSignal", async () => {
      const stopReplacing = new AbortController();
      const engine = create(() => stopReplacing.abort(), stopReplacing.signal);

      const output = outputOf(engine, ["a{{b}}c", "{{123456789 d{{e}}", " f{{g}}"]);

      await expect(output).resolves.toBe("a{{B}}c{{123456789 d{{e}} f{{g}}");
    });

    const { outcome, replaced } = earlierMatchOnceStopped;

    it(`once the callback aborts the stopReplacingSignal, a match found earlier in the same write() ${outcome}`, async () => {
      const stopReplacing = new AbortController();
      const engine = create(() => stopReplacing.abort(), stopReplacing.signal);

      const output = outputOf(engine, ["a{{b}}c{{123456789 d{{e}}", " f{{g}}"]);

      await expect(output).resolves.toBe(
        replaced ? "a{{B}}c{{123456789 d{{e}} f{{g}}" : "a{{b}}c{{123456789 d{{e}} f{{g}}"
      );
    });

    it("errors the stream with the error the callback throws", async () => {
      const guardError = new Error("a {{ was not closed");

      await expect(outputOf(create(throwing(guardError)), ["a{{123", "456789"])).rejects.toBe(guardError);
    });
  });

  describe("+ LookaheadTransformEngine, failing replacement", () => {
    it("errors the stream with the replacement's error, leaving no rejection unhandled", async () => {
      let streamError: unknown;
      const unhandled = await unhandledRejectionsDuring(async () => {
        const engine = new LookaheadTransformEngine({
          searchStrategy: anchors(),
          concurrencyStrategy: new SemaphoreStrategy(4),
          replacement: async () => {
            throw new Error("fragment failed");
          }
        });
        streamError = await outputOf(engine, ["a{{x}}b"]).catch((error: unknown) => error);
      });

      expect(streamError).toEqual(new Error("fragment failed"));
      expect(unhandled).toEqual([]);
    });
  });

  describe.each(lookaheadFailures)("+ LookaheadTransformEngine, failing while the source is still open, when $failure", ({ create }) => {
    it("errors the stream with the error, leaving no rejection unhandled", async () => {
      let streamError: unknown;
      const unhandled = await unhandledRejectionsDuring(async () => {
        streamError = await failureWhileOpen(create(), ["a{{o}}b"]);
        await setImmediate();
      });

      expect(streamError).toBe(lookaheadFailure);
      expect(unhandled).toEqual([]);
    });
  });

  describe("with ReadableStream replacements that never yield, once the stream is cancelled", () => {
    const splits = everyTwoWaySplit("a{{x}}b{{y}}c").map((chunks) => ({ chunks }));

    describe.each(stalledStreamReplacementEngines)("$engine", ({ called, create }) => {
      it.each(splits)("cancels each one it has called, whether or not it was being read, for $chunks", async ({ chunks }) => {
        const cancelled: string[] = [];
        const lastCall = Promise.withResolvers<void>();
        const stream = readContinuously(
          create(cancelled, (match) => {
            if (match === called.at(-1)) lastCall.resolve();
          })
        );
        for (const chunk of chunks) stream.write(chunk);
        await lastCall.promise;
        await setImmediate();

        await stream.stop();
        await setImmediate();

        expect(cancelled.toSorted()).toEqual(called);
      });
    });
  });
});

describe.each(pacedStreamAdaptersUnderContract)("$adapter", ({ unread, unreadWithRoomForOneChunk }) => {
  describe.each(largeReplacementEngines)("+ $engine, with a reader that stops reading", ({ calledOnceFull, create }) => {
    const matches = Array.from({ length: 9 }, (_, index) => `{{${index}}}`);
    const input = [matches.slice(0, 5).join(""), matches.slice(5).join("")];

    it("calls no further replacement once the output of those it has called fills the readable side", async () => {
      const called: string[] = [];
      unread(create((match) => called.push(match)), input);
      await setImmediate();

      expect(called).toHaveLength(calledOnceFull);
    });

    it("emits every replacement, in order, once it is read again", async () => {
      const stream = unread(create(() => {}), input);
      await setImmediate();

      await expect(stream.readToEnd()).resolves.toBe(matches.map(largeReplacementFor).join(""));
    });
  });

  describe("+ SerialTransformEngine, with room for one chunk and a reader that stops reading", () => {
    it("calls no further asynchronous replacement once the output of one fills the readable side", async () => {
      const replacement = vi.fn(async () => "R");

      unreadWithRoomForOneChunk(new SerialTransformEngine({ searchStrategy: anchors(), replacement }), "{{x}}".repeat(4));
      await setImmediate();

      expect(replacement).toHaveBeenCalledOnce();
    });

    it("reads no piece of an asynchronous iterable replacement while the output before its match fills the readable side", async () => {
      const piecesRead: string[] = [];

      unreadWithRoomForOneChunk(
        new SerialTransformEngine({ searchStrategy: anchors(), replacement: recordingReads(piecesRead) }),
        "a{{x}}"
      );
      await setImmediate();

      expect(piecesRead).toEqual([]);
    });
  });
});

describe.each(byteLimitedStreamAdaptersUnderContract)("$adapter", ({ unreadWithRoomForBytes }) => {
  describe("+ LookaheadTransformEngine, with input that starts with a byte order mark filling the readable side, and no reader", () => {
    it("reads no piece of the replacement", async () => {
      const piecesRead: string[] = [];
      const engine = new LookaheadTransformEngine({
        searchStrategy: anchors(),
        concurrencyStrategy: new SemaphoreStrategy(1),
        replacement: recordingReads(piecesRead)
      });

      unreadWithRoomForBytes(engine, "\uFEFF{{a}}", 3);
      await setImmediate();

      expect(piecesRead).toEqual([]);
    });
  });
});
