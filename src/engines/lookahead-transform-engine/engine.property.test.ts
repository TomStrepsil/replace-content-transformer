import { describe, expect } from "vitest";
import { setImmediate } from "node:timers/promises";
import { fc } from "@fast-check/vitest";
import { LookaheadTransformEngine } from "./engine.ts";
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

const TURNS_BEFORE_IT_COUNTS_AS_HUNG = 5_000;

const turns = fc.nat({ max: 2 });
const { matches } = fc.letrec<{ matches: Replaced[]; within: Replaced[] | null }>((tie) => ({
  matches: fc.array(fc.record({ turnsToReturn: turns, turnsToEnd: turns, within: tie("within") }), { maxLength: 5 }),
  within: fc.option(tie("matches"), { maxDepth: 3, depthIdentifier: "nesting" })
}));
const concurrency = fc.integer({ min: 1, max: 3 });
const highWaterMark = fc.integer({ min: 1, max: 4 });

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
      const inputOf = (found: Replaced[]): string => found.map((replaced) => `{{${replacedBy.push(replaced) - 1}}}`).join("-");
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
});
