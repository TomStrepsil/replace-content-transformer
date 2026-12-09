import { describe, it, expect, vi } from "vitest";
import { ReplaceContentTransform } from "./node/transform.ts";
import { ReplaceContentTransformer } from "./web/transformer.ts";
import { mockAsyncEngine, mockEngineKinds, startedSinkOf, textWrittenTo, utf8 } from "../../test/utilities.ts";
import type { ByteEngineSink, TransformEngine } from "../engines/types.ts";

interface DrivenAdapter {
  write(bytes: Uint8Array): void;
  end(): Promise<Uint8Array[]>;
}

const byteAdaptersUnderContract: { adapter: string; drive(engine: TransformEngine): DrivenAdapter }[] = [
  {
    adapter: "ReplaceContentTransform (Node adapter)",
    drive(engine) {
      const transform = new ReplaceContentTransform(engine);
      const output = transform.toArray();
      return {
        write: (bytes) => transform.write(Buffer.from(bytes)),
        end: async () => {
          transform.end();
          return output;
        }
      };
    }
  },
  {
    adapter: "ReplaceContentTransformer (web adapter)",
    drive(engine) {
      const { readable, writable } = new TransformStream(new ReplaceContentTransformer(engine));
      const writer = writable.getWriter();
      const output = Array.fromAsync(readable);
      return {
        write: (bytes) => void writer.write(bytes),
        end: async () => {
          await writer.close();
          return output;
        }
      };
    }
  }
];

const textOf = (chunks: Uint8Array[]) => chunks.map((chunk) => new TextDecoder().decode(chunk));

describe.each(byteAdaptersUnderContract)("$adapter", ({ drive }) => {
  describe.each(mockEngineKinds)("with an engine $engineKind", ({ mockEngine }) => {
    describe("UTF-8 decoding", () => {
      const text = "a£€😀b";

      it("decodes incoming chunks as UTF-8 and passes them to engine.write", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);

        adapter.write(utf8("abc"));
        await adapter.end();

        expect(engine.write).toHaveBeenCalledWith("abc");
      });

      it.each(Array.from({ length: utf8(text).length + 1 }, (_, splitAt) => ({ splitAt })))(
        "keeps 2-, 3- and 4-byte characters intact when a chunk boundary falls inside one (split at byte $splitAt)",
        async ({ splitAt }) => {
          const { engine } = mockEngine();
          const adapter = drive(engine);
          const bytes = utf8(text);

          adapter.write(bytes.subarray(0, splitAt));
          adapter.write(bytes.subarray(splitAt));
          await adapter.end();

          expect(textWrittenTo(engine)).toBe(text);
        }
      );

      it("writes an incomplete trailing sequence to the engine as U+FFFD before engine.end, so no bytes are dropped at the end of the stream", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);

        adapter.write(Uint8Array.of(0x61, 0xe2, 0x82));
        await adapter.end();

        expect(textWrittenTo(engine)).toBe("a�");
        expect(engine.write.mock.invocationCallOrder.at(-1)).toBeLessThan(engine.end.mock.invocationCallOrder[0]);
      });

      it("does not write to the engine on flush when no bytes are pending", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);

        adapter.write(utf8("abc"));
        await adapter.end();

        expect(engine.write).toHaveBeenCalledExactlyOnceWith("abc");
      });

      it.each([
        { name: "in one chunk", chunks: [[0xef, 0xbb, 0xbf, 0x61]] },
        { name: "split across chunks", chunks: [[0xef], [0xbb, 0xbf, 0x61]] }
      ])(
        "emits a leading byte order mark ahead of the engine's output, and writes only the text after it to the engine ($name)",
        async ({ chunks }) => {
          const { engine, onWrite } = mockEngine();
          const adapter = drive(engine);
          const sink = startedSinkOf(engine);
          onWrite((written) => sink.enqueue(written));

          for (const chunk of chunks) adapter.write(Uint8Array.from(chunk));
          const output = await adapter.end();

          expect(textWrittenTo(engine)).toBe("a");
          expect(output.flatMap((chunk) => [...chunk])).toEqual([0xef, 0xbb, 0xbf, 0x61]);
        }
      );
    });

    describe("UTF-8 encoding", () => {
      it("emits a surrogate pair split across two enqueued chunks as one character", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);
        const sink = startedSinkOf(engine);

        sink.enqueue("a\uD83D");
        sink.enqueue("\uDE00b");

        expect(textOf(await adapter.end()).join("")).toBe("a😀b");
      });

      it("completes a held surrogate pair with a chunk the engine enqueues during end", async () => {
        const { engine, onEnd } = mockEngine();
        const adapter = drive(engine);
        const sink = startedSinkOf(engine);
        onEnd(() => sink.enqueue("\uDE00b"));

        sink.enqueue("a\uD83D");

        expect(textOf(await adapter.end()).join("")).toBe("a😀b");
      });

      it("emits a high surrogate still held at the end of the stream as U+FFFD, so no output is dropped", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);

        startedSinkOf(engine).enqueue("a\uD83D");

        expect(textOf(await adapter.end()).join("")).toBe("a�");
      });

      it("emits a high surrogate held before bytes from the engine as U+FFFD, once, since bytes can't complete it", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);
        const sink = startedSinkOf(engine) as ByteEngineSink;

        sink.enqueue("a\uD83D");
        sink.enqueue(utf8("€"));

        expect(textOf(await adapter.end()).join("")).toBe("a�€");
      });

      it("accepts bytes from the engine, so a replacement's bytes need not be decoded and encoded again", () => {
        const { engine } = mockEngine();
        drive(engine);

        expect(startedSinkOf(engine).acceptsBytes).toBe(true);
      });

      it("emits a copy of bytes from the engine, so a replacement that reuses its buffer can't change output already queued", async () => {
        const { engine } = mockEngine();
        const adapter = drive(engine);
        const reused = utf8("a");

        (startedSinkOf(engine) as ByteEngineSink).enqueue(reused);
        reused.set(utf8("b"));

        expect(textOf(await adapter.end())).toEqual(["a"]);
      });
    });
  });

  it("waits for the engine to accept the trailing sequence before calling engine.end", async () => {
    const engine = mockAsyncEngine();
    const trailingSequenceWrite = Promise.withResolvers<void>();
    engine.write.mockResolvedValueOnce(undefined).mockReturnValueOnce(trailingSequenceWrite.promise);
    const adapter = drive(engine);

    adapter.write(Uint8Array.of(0x61, 0xe2, 0x82));
    const ended = adapter.end();
    await vi.waitFor(() => expect(engine.write).toHaveBeenCalledTimes(2));
    expect(engine.end).not.toHaveBeenCalled();

    trailingSequenceWrite.resolve();
    await ended;
    expect(engine.end).toHaveBeenCalledOnce();
  });
});
