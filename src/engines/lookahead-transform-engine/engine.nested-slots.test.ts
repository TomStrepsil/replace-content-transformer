import { describe, it, expect } from "vitest";
import { setImmediate } from "node:timers/promises";
import { LookaheadTransformEngine } from "./engine.ts";
import type { ConcurrencyStrategy } from "./concurrency-strategy/types.ts";
import { PriorityQueueStrategy } from "./concurrency-strategy/priority-queue-strategy.ts";
import { SemaphoreStrategy } from "./concurrency-strategy/semaphore-strategy.ts";
import { breadthFirst, streamOrder } from "./concurrency-strategy/node-comparators.ts";
import { nested, type Nested } from "./nested.ts";
import { RegexSearchStrategy } from "../../search-strategies/regex/search-strategy.ts";
import { collectGarbage } from "../../../test/garbage-collector.ts";
import { asyncIterable, collectEngineSink } from "../../../test/utilities.ts";
import {
  braceStrategy,
  heldSlotCounter,
  never,
  runEngine,
  stalledAfterFirstItem
} from "../../../test/engines/lookahead-transform-engine-fixtures.ts";

type Replacement = AsyncIterable<string> | Nested<string>;
type Replacements = Record<string, () => Replacement | Promise<Replacement>>;

function engineReplacing(
  replacements: Replacements,
  concurrencyStrategy: ConcurrencyStrategy,
  abandonPendingSignal?: AbortSignal
) {
  const called: string[] = [];
  const engine = new LookaheadTransformEngine<object, string>({
    searchStrategy: braceStrategy(),
    replacement: async (match) => {
      called.push(match);
      return replacements[match]?.() ?? asyncIterable(`${match}!`);
    },
    concurrencyStrategy,
    abandonPendingSignal
  });
  return { engine, called };
}

async function* stalledAfter(item: string): AsyncGenerator<string> {
  yield item;
  await never<void>();
}

function pendingRequestCounter(concurrency: number) {
  const inner = new SemaphoreStrategy(concurrency);
  let pending = 0;
  let mostPending = 0;
  const strategy: ConcurrencyStrategy = {
    async acquire() {
      mostPending = Math.max(mostPending, ++pending);
      const release = await inner.acquire();
      pending--;
      return release;
    }
  };
  return { strategy, mostPending: () => mostPending };
}

const strategies: [string, (concurrency: number) => ConcurrencyStrategy][] = [
  ["SemaphoreStrategy", (concurrency) => new SemaphoreStrategy(concurrency)],
  ["PriorityQueueStrategy with streamOrder", (concurrency) => new PriorityQueueStrategy(concurrency, streamOrder)],
  ["PriorityQueueStrategy with breadthFirst", (concurrency) => new PriorityQueueStrategy(concurrency, breadthFirst)]
];

describe("LookaheadTransformEngine", () => {
  describe("concurrency slots around nested() replacements", () => {
    describe.each(strategies)("with %s", (_, strategyOf) => {
      it.each([1, 2, 8])("finishes when later matches want every one of %i slots before a nested match is found", async (concurrency) => {
        const later = concurrency + 1;
        const { sink, chunks } = collectEngineSink();
        const { engine } = engineReplacing({ n: () => nested(asyncIterable("[{{c}}{{c}}]")) }, strategyOf(concurrency));

        await runEngine(engine, sink, ["{{n}}" + "{{d}}".repeat(later)]);

        expect(chunks.join("")).toBe("[c!c!]" + "d!".repeat(later));
      });
    });

    it("finishes when matches nested two levels down find every slot taken", async () => {
      const { sink, chunks } = collectEngineSink();
      const { engine } = engineReplacing(
        { n: () => nested(asyncIterable("[{{m}}{{c}}]")), m: () => nested(asyncIterable("<{{c}}>")) },
        new SemaphoreStrategy(1)
      );

      await runEngine(engine, sink, ["{{n}}{{d}}{{d}}"]);

      expect(chunks.join("")).toBe("[<c!>c!]d!d!");
    });

    it("calls the replacement once for a match that starts in the kept slot, and has released every slot at the end", async () => {
      const slots = heldSlotCounter(1);
      const { engine, called } = engineReplacing({ n: () => nested(asyncIterable("{{c}}")) }, slots.strategy);

      await runEngine(engine, collectEngineSink().sink, ["{{n}}{{d}}"]);
      await setImmediate();

      expect(called).toEqual(["n", "c", "d"]);
      expect(slots.held()).toBe(0);
    });

    it("lends the kept slot to the match being emitted when a later nested() replacement returns, so a match after it can start", async () => {
      const streaming = Promise.withResolvers<void>();
      const laterStarted = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const { engine } = engineReplacing(
        {
          a: async function* () {
            yield "a";
            streaming.resolve();
            await laterStarted.promise;
          },
          n: async () => {
            await streaming.promise;
            return nested(asyncIterable("x"));
          },
          c: () => {
            laterStarted.resolve();
            return asyncIterable("c!");
          }
        },
        new SemaphoreStrategy(2)
      );

      await runEngine(engine, sink, ["{{a}}{{n}}{{c}}"]);

      expect(chunks.join("")).toBe("axc!");
    });

    it("lends the kept slot to the match being emitted when a later nested() replacement returns before it does, so a match after it can start", async () => {
      const nestedReturned = Promise.withResolvers<void>();
      const laterStarted = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const { engine } = engineReplacing(
        {
          a: async () => {
            await nestedReturned.promise;
            await setImmediate();
            return (async function* () {
              yield "a";
              await laterStarted.promise;
            })();
          },
          n: () => {
            nestedReturned.resolve();
            return nested(asyncIterable("x"));
          },
          c: () => {
            laterStarted.resolve();
            return asyncIterable("c!");
          }
        },
        new SemaphoreStrategy(2)
      );

      await runEngine(engine, sink, ["{{a}}{{n}}{{c}}"]);

      expect(chunks.join("")).toBe("axc!");
    });

    it("keeps the kept slot for nested content being emitted when a later nested() replacement returns, though a match between them holds a slot", async () => {
      const emitting = Promise.withResolvers<void>();
      const laterReturned = Promise.withResolvers<void>();
      const { sink, chunks } = collectEngineSink();
      const { engine } = engineReplacing(
        {
          n: () =>
            nested(
              (async function* () {
                emitting.resolve();
                await laterReturned.promise;
                yield "[{{c}}]";
              })()
            ),
          m: async () => {
            await emitting.promise;
            laterReturned.resolve();
            return nested(asyncIterable("m"));
          }
        },
        new SemaphoreStrategy(3)
      );

      await runEngine(engine, sink, ["{{n}}{{l}}{{m}}{{x}}{{y}}"]);

      expect(chunks.join("")).toBe("[c!]l!mx!y!");
    });

    it("keeps one slot between several nested() replacements, leaving the rest to later matches", async () => {
      const { engine, called } = engineReplacing(
        { n: () => nested(stalledAfterFirstItem()), d: () => stalledAfterFirstItem() },
        new SemaphoreStrategy(3)
      );
      engine.start(collectEngineSink().sink);

      await engine.write("{{n}}{{n}}{{n}}{{d}}{{d}}{{d}}");
      await setImmediate();

      expect(called).toEqual(["n", "n", "n", "d", "d"]);
    });

    it("gives a slot back to later matches whenever the match being emitted can use the kept one instead", async () => {
      const gate = Promise.withResolvers<void>();
      async function* gated() {
        await gate.promise;
        yield "a";
      }
      const { engine, called } = engineReplacing(
        { a: gated, b: () => stalledAfterFirstItem(), n: () => nested(asyncIterable("x")), d: () => stalledAfterFirstItem() },
        new SemaphoreStrategy(3)
      );
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{b}}{{n}}{{d}}{{d}}{{d}}");
      await setImmediate();
      expect(called).toEqual(["a", "b", "n", "d"]);

      gate.resolve();
      await setImmediate();

      expect(called).toEqual(["a", "b", "n", "d", "d"]);
    });

    it.each([
      ["every match uses the kept slot", 1, "{{n}}", "{{c}}"],
      ["a later match holds the other slot", 2, "{{n}}{{d}}", "{{c}}"],
      ["each match inside it returns nested() too", 1, "{{n}}", "{{m}}"]
    ])("asks for no more slots at once as nested content grows, when %s", async (_, concurrency, input, found) => {
      const mostRequestedAtOnce = async (count: number) => {
        const requests = pendingRequestCounter(concurrency);
        const { engine } = engineReplacing(
          {
            n: () => nested(asyncIterable(...Array.from({ length: count }, () => found))),
            m: () => nested(asyncIterable("{{c}}{{c}}"))
          },
          requests.strategy
        );
        await runEngine(engine, collectEngineSink().sink, [input]);
        return requests.mostPending();
      };

      expect(await mostRequestedAtOnce(400)).toBe(await mostRequestedAtOnce(100));
    });

    it("keeps nothing of a finished match while a later one could still use its request", async () => {
      const streams = 8;
      const keptAliveByJavaScriptCoresConservativeStackScan = 2;
      const finished: WeakRef<object>[] = [];
      const engines = Array.from(
        { length: streams },
        () =>
          new LookaheadTransformEngine({
            searchStrategy: new RegexSearchStrategy(/\{\{(\w)\}\}/),
            concurrencyStrategy: new PriorityQueueStrategy(1),
            replacement: async (match) => {
              if (match[1] === "n") return nested(stalledAfter("{{a}}."));
              const replacement = asyncIterable("a!");
              finished.push(new WeakRef(match), new WeakRef(replacement));
              return replacement;
            }
          })
      );
      for (const engine of engines) {
        const { sink, chunks } = collectEngineSink();
        engine.start(sink);
        await engine.write("{{n}}.");
        await setImmediate();
        expect(chunks.join("")).toBe("a!.");
      }

      collectGarbage();

      const alive = finished.filter((reference) => reference.deref() !== undefined);
      expect(finished).toHaveLength(2 * streams);
      expect(alive.length).toBeLessThanOrEqual(keptAliveByJavaScriptCoresConservativeStackScan);
      for (const engine of engines) engine.cancel();
    });

    it("keeps nothing of a replacement that returns after cancel(), while another stream holds every slot", async () => {
      const streams = 8;
      const keptAliveByJavaScriptCoresConservativeStackScan = 2;
      const returned: WeakRef<object>[] = [];
      const strategiesInUse: ConcurrencyStrategy[] = [];
      for (let stream = 0; stream < streams; stream++) {
        const strategy = new PriorityQueueStrategy(1);
        strategiesInUse.push(strategy);
        const gate = Promise.withResolvers<void>();
        const { engine, called } = engineReplacing(
          {
            n: () => nested(asyncIterable("{{a}}")),
            a: async () => {
              await gate.promise;
              const replacement = asyncIterable("a!");
              returned.push(new WeakRef(replacement));
              return replacement;
            }
          },
          strategy
        );
        const other = engineReplacing({ d: () => stalledAfterFirstItem() }, strategy);
        engine.start(collectEngineSink().sink);
        other.engine.start(collectEngineSink().sink);
        await engine.write("prefix{{n}}");
        await other.engine.write("{{d}}");
        await setImmediate();
        expect(called).toEqual(["n", "a"]);

        engine.cancel();
        await setImmediate();
        expect(other.called).toEqual(["d"]);
        gate.resolve();
        await setImmediate();
      }

      collectGarbage();

      const alive = returned.filter((reference) => reference.deref() !== undefined);
      expect(returned).toHaveLength(streams);
      expect(alive.length).toBeLessThanOrEqual(keptAliveByJavaScriptCoresConservativeStackScan);
      expect(strategiesInUse).toHaveLength(streams);
    });

    it("starts matches after nested content in stream order, once ones inside it have started in the kept slot", async () => {
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const { sink, chunks } = collectEngineSink();
      const { engine, called } = engineReplacing(
        {
          n: () => nested(asyncIterable("{{a}}{{b}}")),
          a: async function* () {
            await gates[0].promise;
            yield "a";
          },
          b: async function* () {
            await gates[1].promise;
            yield "b";
          }
        },
        new SemaphoreStrategy(1)
      );
      engine.start(sink);
      await engine.write("{{n}}");
      await setImmediate();
      await engine.write("{{d}}{{e}}");
      gates[0].resolve();
      await setImmediate();
      await engine.write("{{f}}");
      gates[1].resolve();

      await engine.end();

      expect(called).toEqual(["n", "a", "b", "d", "e", "f"]);
      expect(chunks.join("")).toBe("abd!e!f!");
    });

    it("looks ahead inside nested content again once the slot that a later match held is free", async () => {
      const laterReturns = Promise.withResolvers<void>();
      const moreContent = Promise.withResolvers<void>();
      const { engine, called } = engineReplacing(
        {
          n: () =>
            nested(
              (async function* () {
                yield "{{a}}";
                await moreContent.promise;
                yield "{{b}}";
              })()
            ),
          a: () => stalledAfterFirstItem(),
          d: async () => {
            await laterReturns.promise;
            return nested(asyncIterable("x"));
          }
        },
        new SemaphoreStrategy(2)
      );
      engine.start(collectEngineSink().sink);
      await engine.write("{{n}}{{d}}");
      await setImmediate();
      laterReturns.resolve();
      await setImmediate();

      moreContent.resolve();
      await setImmediate();

      expect(called).toEqual(["n", "d", "a", "b"]);
    });

    it("rejects with what a strategy rejects a nested match's request with", async () => {
      const refused = new Error("refused");
      let requests = 0;
      const { engine } = engineReplacing(
        { n: () => nested(asyncIterable("{{a}}{{b}}")) },
        { acquire: () => (++requests === 3 ? Promise.reject(refused) : Promise.resolve(() => {})) }
      );

      await expect(runEngine(engine, collectEngineSink().sink, ["{{n}}"])).rejects.toBe(refused);
    });

    it.each([
      ["rejects", () => Promise.reject(new Error("refused"))],
      [
        "throws at",
        () => {
          throw new Error("refused");
        }
      ]
    ])("never calls the replacement of a nested match whose request a strategy %s", async (_, refuse) => {
      const gate = Promise.withResolvers<void>();
      let requests = 0;
      const { engine, called } = engineReplacing(
        {
          n: () => nested(asyncIterable("{{a}}{{b}}")),
          a: async function* () {
            await gate.promise;
            yield "a";
          }
        },
        { acquire: () => (++requests === 3 ? refuse() : Promise.resolve(() => {})) }
      );
      engine.start(collectEngineSink().sink);
      await engine.write("{{n}}");
      await setImmediate();

      gate.resolve();

      await expect(engine.end()).rejects.toThrow("refused");
      expect(called).toEqual(["n", "a"]);
    });

    it("carries on past a rejected request of a match that had started in the kept slot, and makes a new one for the next", async () => {
      const refusal = Promise.withResolvers<() => void>();
      const moreContent = Promise.withResolvers<void>();
      let requests = 0;
      const { sink, chunks } = collectEngineSink();
      const { engine } = engineReplacing(
        {
          n: () =>
            nested(
              (async function* () {
                yield "{{a}}";
                await moreContent.promise;
                yield "{{b}}";
              })()
            )
        },
        { acquire: () => (++requests === 2 ? refusal.promise : Promise.resolve(() => {})) }
      );
      engine.start(sink);
      await engine.write("{{n}}");
      await setImmediate();
      expect(chunks.join("")).toBe("a!");

      refusal.reject(new Error("refused"));
      await setImmediate();
      moreContent.resolve();
      await engine.end();

      expect(chunks.join("")).toBe("a!b!");
      expect(requests).toBe(3);
    });

    it("waits for the slot of a match outside nested content that a strategy grants after a later nested() match's", async () => {
      const gate = Promise.withResolvers<void>();
      const lateGrant = Promise.withResolvers<() => void>();
      let requests = 0;
      const { sink, chunks } = collectEngineSink();
      const { engine, called } = engineReplacing(
        {
          a: async function* () {
            await gate.promise;
            yield "a";
          },
          n: () => nested(asyncIterable("x"))
        },
        { acquire: () => (++requests === 2 ? lateGrant.promise : Promise.resolve(() => {})) }
      );
      engine.start(sink);
      await engine.write("{{a}}{{b}}{{n}}");
      gate.resolve();
      await setImmediate();
      expect(called).toEqual(["a", "n"]);

      lateGrant.resolve(() => {});
      await engine.end();

      expect(chunks.join("")).toBe("ab!x");
    });

    it("releases the kept slot once the last nested() replacement has been emitted", async () => {
      const slots = heldSlotCounter(1);
      const { sink, chunks } = collectEngineSink();
      const { engine } = engineReplacing({ n: () => nested(asyncIterable("x")) }, slots.strategy);
      engine.start(sink);

      await engine.write("{{n}}");
      await setImmediate();

      expect(chunks.join("")).toBe("x");
      expect(slots.held()).toBe(0);
    });

    it("releases the kept slot on cancel()", async () => {
      const slots = heldSlotCounter(2);
      const { engine } = engineReplacing({ n: () => nested(stalledAfterFirstItem()) }, slots.strategy);
      engine.start(collectEngineSink().sink);
      await engine.write("{{n}}{{n}}");
      await setImmediate();
      expect(slots.held()).toBe(1);

      engine.cancel();
      await setImmediate();

      expect(slots.held()).toBe(0);
    });

    it("releases the kept slot when the sink's ready() throws before a returned nested() replacement is emitted", async () => {
      const slots = heldSlotCounter(1);
      const { engine } = engineReplacing({ n: () => nested(asyncIterable("x")) }, slots.strategy);
      const readiness = [
        () => undefined,
        () => setImmediate(),
        () => {
          throw new Error("sink failed");
        }
      ];
      engine.start({ ...collectEngineSink().sink, ready: () => readiness.shift()!() });

      await engine.write("prefix{{n}}");

      await expect(engine.end()).rejects.toThrow("sink failed");
      expect(slots.held()).toBe(0);
    });

    it("releases the kept slot when abandonPendingSignal aborts, though output is held up", async () => {
      const abandon = new AbortController();
      const slots = heldSlotCounter(1);
      const { engine } = engineReplacing({ n: () => nested(asyncIterable("{{c}}")) }, slots.strategy, abandon.signal);
      engine.start({ ...collectEngineSink().sink, ready: () => never<void>() });
      await engine.write("{{n}}");
      await setImmediate();
      expect(slots.held()).toBe(1);

      abandon.abort();

      expect(slots.held()).toBe(0);
    });

    it("closes the source of a nested() replacement that returns after an abandonPendingSignal abort, while the kept slot is in use", async () => {
      const abandon = new AbortController();
      const streaming = Promise.withResolvers<void>();
      const returning = Promise.withResolvers<void>();
      let closed = false;
      const source: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: "x" }),
          return: async () => {
            closed = true;
            return { done: true, value: undefined };
          }
        })
      };
      const { engine } = engineReplacing(
        {
          n: () => nested(asyncIterable("{{c}}")),
          c: async function* () {
            yield "c";
            await streaming.promise;
          },
          m: async () => {
            await returning.promise;
            return nested(source);
          }
        },
        new SemaphoreStrategy(2),
        abandon.signal
      );
      const { sink, chunks } = collectEngineSink();
      engine.start(sink);
      await engine.write("{{n}}{{m}}");
      await setImmediate();

      abandon.abort();
      returning.resolve();
      await setImmediate();
      streaming.resolve();
      await engine.end();
      await setImmediate();

      expect(chunks.join("")).toBe("c{{m}}");
      expect(closed).toBe(true);
    });

    it("holds the kept slot past an abandonPendingSignal abort until the replacement using it ends", async () => {
      const abandon = new AbortController();
      const gate = Promise.withResolvers<void>();
      const slots = heldSlotCounter(1);
      const { engine } = engineReplacing(
        {
          n: () => nested(asyncIterable("{{c}}")),
          c: async function* () {
            yield "c";
            await gate.promise;
          }
        },
        slots.strategy,
        abandon.signal
      );
      engine.start(collectEngineSink().sink);
      await engine.write("{{n}}");
      await setImmediate();

      abandon.abort();
      expect(slots.held()).toBe(1);

      gate.resolve();
      await engine.end();
      expect(slots.held()).toBe(0);
    });

    it("holds the kept slot past an abandonPendingSignal abort while a match streams in it, after a later nested() replacement has returned", async () => {
      const abandon = new AbortController();
      const gate = Promise.withResolvers<void>();
      const slots = heldSlotCounter(2);
      const { engine, called } = engineReplacing(
        {
          n: () => nested(asyncIterable("{{c}}{{m}}")),
          c: async function* () {
            yield "c";
            await gate.promise;
          },
          m: () => nested(asyncIterable("x"))
        },
        slots.strategy,
        abandon.signal
      );
      engine.start(collectEngineSink().sink);
      await engine.write("{{n}}");
      await setImmediate();
      expect(called).toEqual(["n", "c", "m"]);

      abandon.abort();
      expect(slots.held()).toBe(1);

      gate.resolve();
      await engine.end();
      expect(slots.held()).toBe(0);
    });

    it("holds the slot of a streaming match when a nested() replacement returns after an abandonPendingSignal abort", async () => {
      const abandon = new AbortController();
      const gate = Promise.withResolvers<void>();
      const returning = Promise.withResolvers<void>();
      const slots = heldSlotCounter(2);
      const { engine } = engineReplacing(
        {
          a: async function* () {
            yield "a";
            await gate.promise;
          },
          m: async () => {
            await returning.promise;
            return nested(asyncIterable("x"));
          }
        },
        slots.strategy,
        abandon.signal
      );
      engine.start(collectEngineSink().sink);
      await engine.write("{{a}}{{m}}");
      await setImmediate();

      abandon.abort();
      returning.resolve();
      await setImmediate();
      expect(slots.held()).toBe(1);

      gate.resolve();
      await engine.end();
      expect(slots.held()).toBe(0);
    });
  });
});
