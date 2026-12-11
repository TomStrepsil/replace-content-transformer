/** What callgrind counted in one measured region: instructions, and CodSpeed's estimate of the cycles they take, in its own scaled units. */
export interface SimulatedCost {
  instructions: number;
  cycles: number;
}

/** B's cycles over A's, as a natural log. */
export const logRatio = ({ a, b }: { a: SimulatedCost; b: SimulatedCost }) => Math.log(b.cycles / a.cycles);

/** A simulated B/A as reports give it, to three places. */
export const simulatedRatio = (ratio: number) => `${ratio.toFixed(3)}x`;

const TRIGGER = "desc: Trigger: ";
const CLIENT_REQUEST = "Client Request: ";
const POSITIONS = "positions: ";
const EVENTS = "events: ";
const TOTALS = "totals: ";
const FUNCTION = "fn=";
const CALLED_FUNCTION = "cfn=";
const CALLS = "calls=";
const COST_LINE = /^[0-9+\-*]/;
const GLIBC_ALLOCATOR_ENTRY = /^(malloc|free|calloc|realloc|posix_memalign|aligned_alloc|memalign|valloc|pvalloc)(@@?GLIBC_[\d.]+)?$/;

const fields = (line: string, prefix: string) => line.slice(prefix.length).trim().split(/\s+/);

function reachableFrom(starts: Iterable<string>, calls: Map<string, Set<string>>): Set<string> {
  const reached = new Set(starts);
  for (const caller of reached) for (const called of calls.get(caller) ?? []) reached.add(called);
  return reached;
}

/**
 * The cost of each part of a callgrind output that a client request named
 * `label` dumped, in order, without what glibc's allocator spent inside it.
 * Callgrind writes a part per dump, each naming what triggered it, its events,
 * each function's costs and its calls' inclusive costs, and at its end their
 * totals, leaving out trailing zeros.
 *
 * What `malloc` and `free` do inside depends on the state of their free lists,
 * which what the process did before the measured region leaves different from
 * one run to the next. So each call into one of the allocator's public entry
 * points from outside the allocator is taken out of the totals with everything
 * it did, while what calls it, and so how often, still counts. The allocator
 * is its entry points and every function the part shows them reaching, so
 * glibc's internal names don't matter, and a call an internal function makes
 * back into an entry point, already in the cost of the call into the
 * allocator, isn't taken out again.
 */
export function partCosts(callgrind: string, label: string): SimulatedCost[] {
  const costs: SimulatedCost[] = [];
  let inPart = false;
  let positions = 1;
  let events: string[] = [];
  let caller = "";
  let called = "";
  let callCost = false;
  let calls = new Map<string, Set<string>>();
  let entryCalls: { caller: string; called: string; cost: number[] }[] = [];
  for (const line of callgrind.split("\n")) {
    if (line.startsWith(TRIGGER)) {
      inPart = line.slice(TRIGGER.length).trim() === `${CLIENT_REQUEST}${label}`;
      calls = new Map();
      entryCalls = [];
    } else if (!inPart) continue;
    else if (line.startsWith(POSITIONS)) positions = fields(line, POSITIONS).length;
    else if (line.startsWith(EVENTS)) events = fields(line, EVENTS);
    else if (line.startsWith(FUNCTION)) caller = line.slice(FUNCTION.length);
    else if (line.startsWith(CALLED_FUNCTION)) {
      called = line.slice(CALLED_FUNCTION.length);
      calls.set(caller, (calls.get(caller) ?? new Set()).add(called));
    } else if (line.startsWith(CALLS)) callCost = true;
    else if (callCost && COST_LINE.test(line)) {
      callCost = false;
      if (GLIBC_ALLOCATOR_ENTRY.test(called)) entryCalls.push({ caller, called, cost: line.trim().split(/\s+/).slice(positions).map(Number) });
    } else if (line.startsWith(TOTALS)) {
      inPart = false;
      const allocator = reachableFrom(
        [...calls.keys(), ...entryCalls.map(({ called }) => called)].filter((name) => GLIBC_ALLOCATOR_ENTRY.test(name)),
        calls
      );
      const totals = fields(line, TOTALS).map(Number);
      const count = (event: string) => {
        const index = events.indexOf(event);
        if (index === -1) throw new Error(`callgrind output has no ${event} event`);
        const outside = entryCalls.filter(({ caller }) => !allocator.has(caller)).reduce((sum, { cost }) => sum + (cost[index] ?? 0), 0);
        return (totals[index] ?? 0) - outside;
      };
      costs.push({ instructions: count("Ir"), cycles: count("Ct") });
    }
  }
  return costs;
}

/** The cost of the first part of a callgrind output that a client request named `label` dumped, as {@link partCosts} counts it. */
export function measuredCost(callgrind: string, label: string): SimulatedCost {
  const [cost] = partCosts(callgrind, label);
  if (!cost) throw new Error(`callgrind output has no part dumped by ${label}`);
  return cost;
}
