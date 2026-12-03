/**
 * Public-API drivers: each exported strategy through each adapter, at each
 * chunk size, using only what the package exports, so that the performance
 * gate (#164) and history (#165) can reuse them. Keep their ids stable.
 */
import { once } from "node:events";
import type { Transform } from "node:stream";
import type { Use } from "../select.ts";
import { HeldCounter } from "./held-counter.ts";
import { SHORT_STREAM_LENGTH, type LoadedSubjects, type LoadFailure, type Scenario, type Subject } from "./types.ts";

const ROOT_MODULE = "src/index.ts";
const WEB_MODULE = "src/adapters/web/index.ts";
const NODE_MODULE = "src/adapters/node/index.ts";

const entryPointFailures: LoadFailure[] = [];

async function exportsOf<T>(module: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    entryPointFailures.push({ module, message: error instanceof Error ? error.message : String(error) });
    return {} as T;
  }
}

const root = await exportsOf(ROOT_MODULE, () => import("../../../../src/index.ts"));
const web = await exportsOf(WEB_MODULE, () => import("../../../../src/adapters/web/index.ts"));
const node = await exportsOf(NODE_MODULE, () => import("../../../../src/adapters/node/index.ts"));

const ENTRY_POINTS = {
  root: { module: ROOT_MODULE, exports: root as Record<string, unknown> },
  web: { module: WEB_MODULE, exports: web as Record<string, unknown> },
  node: { module: NODE_MODULE, exports: node as Record<string, unknown> }
};

type EntryPoint = keyof typeof ENTRY_POINTS;
type Needs = Partial<Record<EntryPoint, string[]>>;

function usesOf(needs: Needs): Use[] {
  return Object.entries(needs).flatMap(([entryPoint, names]) =>
    names.map((name) => ({ module: ENTRY_POINTS[entryPoint as EntryPoint].module, export: name }))
  );
}

function isExported(needs: Needs): boolean {
  return Object.entries(needs).every(([entryPoint, names]) =>
    names.every((name) => ENTRY_POINTS[entryPoint as EntryPoint].exports[name] !== undefined)
  );
}

const REPLACEMENT = "Ada";
const PARAGRAPHS = 500;
const CHUNK_SIZES = [64, 1024, 16 * 1024];

type TransformEngine = import("../../../../src/index.ts").TransformEngine;
type Bytes = Uint8Array<ArrayBuffer>;
type Chunk = string | Bytes;

interface Replacing {
  replacement(match: unknown): string;
}

interface StrategyDriver {
  id: string;
  needs: Needs;
  create(): { matchToString(match: never): string };
}

interface EngineDriver {
  id: string;
  needs: Needs;
  create(searchStrategy: StrategyDriver["create"], replacing: Replacing): TransformEngine;
}

interface AdapterDriver {
  id: string;
  needs: Needs;
  input: "bytes" | "strings";
  run(engine: TransformEngine, chunks: Chunk[], sink: (chunk: Chunk) => void): Promise<void>;
  count(engine: TransformEngine, chunks: Chunk[], counter: HeldCounter): Promise<void>;
}

const strategies: StrategyDriver[] = [
  {
    id: "string-anchor",
    needs: { root: ["StringAnchorSearchStrategy"] },
    create: () => new root.StringAnchorSearchStrategy(["{{", "}}"])
  },
  {
    id: "regex",
    needs: { root: ["RegexSearchStrategy"] },
    create: () => new root.RegexSearchStrategy(/\{\{(\w+)\}\}/)
  },
  {
    id: "balanced-pair",
    needs: { root: ["BalancedPairSearchStrategy"] },
    create: () => new root.BalancedPairSearchStrategy("{{", "}}")
  }
];

async function* yieldOnce<T>(value: T): AsyncIterable<T> {
  yield value;
}

const engines: EngineDriver[] = [
  {
    id: "serial",
    needs: { root: ["SerialTransformEngine"] },
    create: (createStrategy, { replacement }) =>
      new root.SerialTransformEngine({ searchStrategy: createStrategy() as never, replacement })
  },
  {
    id: "lookahead",
    needs: { root: ["LookaheadTransformEngine", "SemaphoreStrategy"] },
    create: (createStrategy, { replacement }) =>
      new root.LookaheadTransformEngine({
        searchStrategy: createStrategy() as never,
        replacement: async (match) => yieldOnce(replacement(match)),
        concurrencyStrategy: new root.SemaphoreStrategy(4)
      })
  }
];

const encoder = new TextEncoder();

function streamOf<T extends Chunk>(chunks: T[]): ReadableStream<T> {
  let next = 0;
  return new ReadableStream<T>({
    pull(controller) {
      if (next < chunks.length) controller.enqueue(chunks[next++]);
      else controller.close();
    }
  });
}

function macrotask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

function webAdapter(
  id: string,
  needs: Needs,
  input: AdapterDriver["input"],
  pair: (engine: TransformEngine) => ReadableWritablePair<Chunk, Chunk>
): AdapterDriver {
  return {
    id,
    needs,
    input,
    async run(engine, chunks, sink) {
      const reader = streamOf(chunks).pipeThrough(pair(engine)).getReader();
      for (let read = await reader.read(); !read.done; read = await reader.read()) sink(read.value);
    },
    async count(engine, chunks, counter) {
      const { readable, writable } = pair(engine);
      const read = (async () => {
        for await (const chunk of readable) counter.emitted(chunk);
      })();
      const writer = writable.getWriter();
      for (const chunk of chunks) {
        await writer.write(chunk);
        counter.wrote(chunk.length);
        await macrotask();
        counter.settled();
      }
      await writer.close();
      await read;
    }
  };
}

function nodeTransformOf(engine: TransformEngine): Transform {
  return new node.ReplaceContentTransform(engine);
}

const adapters: AdapterDriver[] = [
  webAdapter("web-transformer", { web: ["ReplaceContentTransformer"] }, "bytes", (engine) =>
    new TransformStream(new web.ReplaceContentTransformer(engine)) as ReadableWritablePair<Chunk, Chunk>
  ),
  webAdapter("web-text-transformer", { web: ["ReplaceContentTextTransformer"] }, "strings", (engine) =>
    new TransformStream(new web.ReplaceContentTextTransformer(engine)) as ReadableWritablePair<Chunk, Chunk>
  ),
  webAdapter("web-text-transformer-decoded", { web: ["ReplaceContentTextTransformer"] }, "bytes", (engine) => {
    const decoder = new TextDecoderStream();
    const readable = decoder.readable
      .pipeThrough(new TransformStream(new web.ReplaceContentTextTransformer(engine)))
      .pipeThrough(new TextEncoderStream());
    return { writable: decoder.writable, readable } as unknown as ReadableWritablePair<Chunk, Chunk>;
  }),
  webAdapter("web-transformer-encoded", { web: ["ReplaceContentTransformer"] }, "strings", (engine) => {
    const encoder = new TextEncoderStream();
    const readable = encoder.readable
      .pipeThrough(new TransformStream(new web.ReplaceContentTransformer(engine)))
      .pipeThrough(new TextDecoderStream());
    return { writable: encoder.writable, readable } as unknown as ReadableWritablePair<Chunk, Chunk>;
  }),
  webAdapter("web-stream", { web: ["ReplaceContentStream"] }, "bytes", (engine) =>
    new web.ReplaceContentStream(engine) as unknown as ReadableWritablePair<Chunk, Chunk>
  ),
  webAdapter("web-text-stream", { web: ["ReplaceContentTextStream"] }, "strings", (engine) =>
    new web.ReplaceContentTextStream(engine) as unknown as ReadableWritablePair<Chunk, Chunk>
  ),
  {
    id: "node-transform",
    needs: { node: ["ReplaceContentTransform"] },
    input: "bytes",
    async run(engine, chunks, sink) {
      const transform = nodeTransformOf(engine);
      transform.on("data", sink);
      const ended = once(transform, "end");
      for (const chunk of chunks) {
        if (!transform.write(chunk)) await once(transform, "drain");
      }
      transform.end();
      await ended;
    },
    async count(engine, chunks, counter) {
      const transform = nodeTransformOf(engine);
      transform.on("data", (chunk: Chunk) => counter.emitted(chunk));
      const ended = once(transform, "end");
      for (const chunk of chunks) {
        await new Promise((resolve) => transform.write(chunk, resolve));
        counter.wrote(chunk.length);
        await macrotask();
        counter.settled();
      }
      transform.end();
      await ended;
    }
  }
];

const document = Array.from(
  { length: PARAGRAPHS },
  (_, i) => `<p>Paragraph ${i} for {{name}}, with some filler text — and «quotes».</p>\n`
).join("");
const shortDocument = "<p>Hello {{name}}, your order has shipped.</p>";

const expectedOutputOf = (text: string) => text.replaceAll("{{name}}", REPLACEMENT);

function chunksOf(text: string, size: number, input: AdapterDriver["input"]): Chunk[] {
  const whole: Chunk = input === "bytes" ? encoder.encode(text) : text;
  const chunks: Chunk[] = [];
  for (let at = 0; at < whole.length; at += size) chunks.push(whole.slice(at, at + size));
  return chunks;
}

function scenario(
  name: string,
  text: string,
  size: number,
  { strategy, engine, adapter }: { strategy: StrategyDriver; engine: EngineDriver; adapter: AdapterDriver }
): Scenario {
  const chunks = chunksOf(text, size, adapter.input);
  const unitsOf = (replaced: string) => (adapter.input === "bytes" ? encoder.encode(replaced).length : replaced.length);
  const timed: Replacing = { replacement: () => REPLACEMENT };
  const expected = expectedOutputOf(text);
  return {
    name,
    shortStream: text.length < SHORT_STREAM_LENGTH,
    async run() {
      let outputChunks = 0;
      await adapter.run(engine.create(strategy.create, timed), chunks, () => outputChunks++);
      return outputChunks;
    },
    async check() {
      const timedOutput = new HeldCounter();
      await adapter.run(engine.create(strategy.create, timed), chunks, (chunk) => timedOutput.emitted(chunk));
      if (timedOutput.output() !== expected) throw new Error(`${name}: the timed run's output isn't the document with every {{name}} replaced`);

      const counter = new HeldCounter();
      const searchStrategy = strategy.create();
      const counting: Replacing = {
        replacement: (match) => {
          counter.replaced(unitsOf(searchStrategy.matchToString(match as never)), unitsOf(REPLACEMENT));
          return REPLACEMENT;
        }
      };
      await adapter.count(engine.create(() => searchStrategy, counting), chunks, counter);
      if (counter.output() !== expected) throw new Error(`${name}: the counting run's output isn't the document with every {{name}} replaced`);
      return counter.counts();
    }
  };
}

function subjectOf(strategy: StrategyDriver, engine: EngineDriver, adapter: AdapterDriver): Subject[] {
  const parts = { strategy, engine, adapter };
  const needs = [strategy.needs, engine.needs, adapter.needs];
  if (!needs.every(isExported)) return [];
  return [{
    id: `api/${strategy.id}/${adapter.id}/${engine.id}`,
    suite: "api",
    labels: [strategy.id, adapter.id, engine.id],
    uses: needs.flatMap(usesOf),
    scenarios: [
      ...CHUNK_SIZES.map((size) => scenario(`${size >= 1024 ? `${size / 1024} KiB` : `${size} B`} chunks`, document, size, parts)),
      scenario("short stream", shortDocument, shortDocument.length, parts)
    ]
  }];
}

const [serial, lookahead] = engines;
const [stringAnchor] = strategies;

/**
 * Every exported strategy through every adapter with `SerialTransformEngine`,
 * and the string anchor strategy through every adapter with `LookaheadTransformEngine`,
 * leaving out any that the side measured doesn't export, with the entry points that didn't load.
 */
export function apiSubjects(): LoadedSubjects {
  return {
    subjects: [
      ...strategies.flatMap((strategy) => adapters.flatMap((adapter) => subjectOf(strategy, serial, adapter))),
      ...adapters.flatMap((adapter) => subjectOf(stringAnchor, lookahead, adapter))
    ],
    failures: entryPointFailures
  };
}
