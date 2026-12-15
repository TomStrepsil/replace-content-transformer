import { describe, expect } from "vitest";
import { setImmediate } from "node:timers/promises";
import { fc } from "@fast-check/vitest";
import { LookaheadTransformEngine } from "./engine.ts";
import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import { PriorityQueueStrategy } from "./concurrency-strategy/priority-queue-strategy.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { breadthFirst, streamOrder } from "./concurrency-strategy/node-comparators.ts";
import { nested } from "./nested.ts";
import { StringAnchorSearchStrategy } from "../../search-strategies/string-anchor/search-strategy.ts";
import { collectEngineSink } from "../../../test/utilities.ts";
import { fuzz } from "../../../test/fuzz/fuzz.ts";

type Replaced = { turnsToReturn: number; turnsToEnd: number; within: Replaced[] | null };

const strategies = {
  SemaphoreStrategy: (concurrency: number) => new SemaphoreStrategy(concurrency),
  streamOrder: (concurrency: number) => new PriorityQueueStrategy(concurrency, streamOrder),
  breadthFirst: (concurrency: number) => new PriorityQueueStrategy(concurrency, breadthFirst)
};

const interruptions = ["cancel", "abandonPendingSignal", "stopReplacingSignal", "sink fails", "replacement rejects", "source fails"] as const;
type Interruption = { by: (typeof interruptions)[number]; afterTurns: number; afterMicrotasks: number; atCall: number };

const TURNS_BEFORE_IT_COUNTS_AS_HUNG = 5_000;
const TURNS_TO_CLEAN_UP = 20;

const turns = fc.nat({ max: 2 });
const { matches } = fc.letrec<{ matches: Replaced[]; within: Replaced[] | null }>((tie) => ({
  matches: fc.array(fc.record({ turnsToReturn: turns, turnsToEnd: turns, within: tie("within") }), { maxLength: 5 }),
  within: fc.option(tie("matches"), { maxDepth: 3, depthIdentifier: "nesting" })
}));
const concurrency = fc.integer({ min: 1, max: 3 });
const highWaterMark = fc.integer({ min: 1, max: 4 });

const interruption: fc.Arbitrary<Interruption> = fc.record({
  by: fc.constantFrom(...interruptions),
  afterTurns: fc.nat({ max: 8 }),
  afterMicrotasks: fc.nat({ max: 20 }),
  atCall: fc.nat({ max: 6 })
});

function countingHeldSlots(inner: ConcurrencyStrategy) {
  let held = 0;
  const strategy: ConcurrencyStrategy = {
    async acquire(node) {
      const release = await inner.acquire(node);
      held++;
      return () => {
        held--;
        release();
      };
    }
  };
  return { strategy, held: () => held };
}

function inputListing(replacedBy: Replaced[]): (found: Replaced[]) => string {
  return (found) => found.map((replaced) => `{{${replacedBy.push(replaced) - 1}}}`).join("-");
}

function failingAt(call: number, message: string): () => void {
  let calls = 0;
  return () => {
    if (calls++ === call) throw new Error(message);
  };
}

async function afterTurns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn++) await setImmediate();
}

async function finishes(work: Promise<void>): Promise<boolean> {
  let finished = false;
  const finishing = work.then(() => {
    finished = true;
  });
  for (let turn = 0; turn < TURNS_BEFORE_IT_COUNTS_AS_HUNG && !finished; turn++) {
    await Promise.race([finishing, setImmediate()]);
  }
  return finished;
}

describe.each(Object.entries(strategies))("LookaheadTransformEngine with %s, over generated nested() trees", (name, strategyOf) => {
  fuzz(
    `lookahead-nested/${name}`,
    "finishes with every replacement in stream order, never more of them active than the concurrency",
    [matches, concurrency, highWaterMark],
    async (root: Replaced[], concurrency: number, highWaterMark: number) => {
      const replacedBy: Replaced[] = [];
      const inputOf = inputListing(replacedBy);
      const outputOf = (found: Replaced[]): string =>
        found.map(({ within }) => (within === null ? "R" : `[${outputOf(within)}]`)).join("-");
      let active = 0;
      let mostActive = 0;

      const { sink, chunks } = collectEngineSink();
      const engine = new LookaheadTransformEngine({
        searchStrategy: new StringAnchorSearchStrategy(["{{", "}}"]),
        concurrencyStrategy: strategyOf(concurrency),
        highWaterMark,
        replacement: async (match) => {
          const { turnsToReturn, turnsToEnd, within } = replacedBy[Number(match.slice(2, -2))];
          mostActive = Math.max(mostActive, ++active);
          await afterTurns(turnsToReturn);
          if (within !== null) {
            active--;
            return nested(
              (async function* () {
                await afterTurns(turnsToEnd);
                yield `[${inputOf(within)}]`;
              })()
            );
          }
          return (async function* () {
            yield "R";
            await afterTurns(turnsToEnd);
            active--;
          })();
        }
      });
      engine.start(sink);

      const finished = await finishes(engine.write(inputOf(root)).then(() => engine.end()));

      expect(finished).toBe(true);
      expect(chunks.join("")).toBe(outputOf(root));
      expect(mostActive).toBeLessThanOrEqual(concurrency);
    }
  );

  fuzz(
    `lookahead-interrupted/${name}`,
    "ends, releases every slot once and leaves no replacement open, however the stream is interrupted",
    [matches, concurrency, highWaterMark, interruption],
    async (root: Replaced[], concurrency: number, highWaterMark: number, { by, afterTurns: turnsBefore, afterMicrotasks, atCall }: Interruption) => {
      const replacedBy: Replaced[] = [];
      const inputOf = inputListing(replacedBy);
      const { strategy, held } = countingHeldSlots(strategyOf(concurrency));
      const failWhen = (interruption: Interruption["by"]) => (by === interruption ? failingAt(atCall, interruption) : () => {});
      const enqueue = failWhen("sink fails");
      const callReplacement = failWhen("replacement rejects");
      const readSource = failWhen("source fails");
      const open = new Set<AsyncIterator<string>>();
      const source = (text: string, turnsToEnd: number): AsyncIterable<string> => {
        async function* pieces() {
          readSource();
          yield text;
          await afterTurns(turnsToEnd);
        }
        const reading = pieces();
        const closing = async (result: Promise<IteratorResult<string>>) => {
          try {
            const { done } = await result;
            if (done) open.delete(iterator);
            return await result;
          } catch (error) {
            open.delete(iterator);
            throw error;
          }
        };
        const iterator = { next: () => closing(reading.next()), return: () => closing(reading.return(undefined)) };
        open.add(iterator);
        return { [Symbol.asyncIterator]: () => iterator };
      };
      const abandon = new AbortController();
      const stop = new AbortController();
      const engine = new LookaheadTransformEngine({
        searchStrategy: new StringAnchorSearchStrategy(["{{", "}}"]),
        concurrencyStrategy: strategy,
        highWaterMark,
        ...(by === "abandonPendingSignal" && { abandonPendingSignal: abandon.signal }),
        ...(by === "stopReplacingSignal" && { stopReplacingSignal: stop.signal }),
        replacement: async (match) => {
          const { turnsToReturn, turnsToEnd, within } = replacedBy[Number(match.slice(2, -2))];
          await afterTurns(turnsToReturn);
          callReplacement();
          return within === null ? source("R", turnsToEnd) : nested(source(`[${inputOf(within)}]`, turnsToEnd));
        }
      });
      engine.start({ enqueue, error: () => {} });

      const ending = finishes(
        engine
          .write(inputOf(root))
          .then(() => engine.end())
          .catch(() => {})
      );
      await afterTurns(turnsBefore);
      for (let microtask = 0; microtask < afterMicrotasks; microtask++) await Promise.resolve();
      if (by === "cancel") engine.cancel();
      abandon.abort();
      stop.abort();

      expect(await ending).toBe(true);
      for (let turn = 0; turn < TURNS_TO_CLEAN_UP && (held() !== 0 || open.size > 0); turn++) await setImmediate();
      expect(held()).toBe(0);
      expect(open.size).toBe(0);
    }
  );
});
