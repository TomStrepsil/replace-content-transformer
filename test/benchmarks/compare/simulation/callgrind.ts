/** What callgrind counted in one measured region: instructions, and CodSpeed's estimate of the cycles they take, in its own scaled units. */
export interface SimulatedCost {
  instructions: number;
  cycles: number;
}

/** B's cycles over A's, as a natural log. */
export const logRatio = ({ a, b }: { a: SimulatedCost; b: SimulatedCost }) => Math.log(b.cycles / a.cycles);

const TRIGGER = "desc: Trigger: Client Request: ";
const EVENTS = "events: ";
const TOTALS = "totals: ";

/**
 * The cost of the part of a callgrind output file that a client request named
 * `label` dumped. Callgrind writes a part per dump, each naming what triggered
 * it, its events, and at its end their totals, leaving out trailing zeros.
 */
export function measuredCost(callgrind: string, label: string): SimulatedCost {
  let events: string[] = [];
  let inPart = false;
  for (const line of callgrind.split("\n")) {
    if (line.startsWith(TRIGGER)) inPart = line.slice(TRIGGER.length).trim() === label;
    else if (line.startsWith(EVENTS)) events = line.slice(EVENTS.length).trim().split(/\s+/);
    else if (inPart && line.startsWith(TOTALS)) {
      const totals = line.slice(TOTALS.length).trim().split(/\s+/).map(Number);
      const count = (event: string) => {
        const index = events.indexOf(event);
        if (index === -1) throw new Error(`callgrind output has no ${event} event`);
        return totals[index] ?? 0;
      };
      return { instructions: count("Ir"), cycles: count("Ct") };
    }
  }
  throw new Error(`callgrind output has no part dumped by ${label}`);
}
