import { pairKey, type FailedProcess, type MeasuredPair, type SimulatedPair, type SimulationResult, type Unpaired, type WorkerResult } from "./protocol.ts";
import type { Machine, RuntimeName } from "./runtime.ts";
import { CYCLE, type Round } from "./scheduler.ts";
import {
  geometricMean,
  interactionBeyondNoise,
  judge,
  meanInterval,
  noiseBand,
  simulatedVerdict,
  type Band,
  type Interval,
  type Verdict,
  wholeCycles
} from "./statistics.ts";
import { logRatio, simulatedRatio } from "./simulation/callgrind.ts";
import type { WorkCounts } from "./subjects/types.ts";

export const SCHEMA_VERSION = 2;

const PROCESSES_FOR_A_VERDICT = 2;

export const ONE_PROCESS_WARNING =
  "**One process per runtime**, so no other process can disagree: a side that runs slow or fast throughout it reads as a real change. Treat the verdicts as provisional, and run with `--processes 2` or more before quoting them.";

/** A value and its 95% confidence interval. */
export type Estimate = Omit<Interval, "n">;

export type Method = "wall clock" | "simulation";

interface MeasuredResult {
  runtime: RuntimeName;
  subject: string;
  scenario: string;
  shortStream: boolean;
  /** B's time or simulated cost over A's. */
  ratio: Estimate;
  /** The ratios between which B and A count as the same: the A/A′ band by wall clock, the floor by simulation. */
  band: Band;
  verdict: Verdict;
  counts: { a: WorkCounts; b: WorkCounts };
  heap?: { a: number; b: number };
}

/** How a simulated change fared with optimisation on: still beyond the optimised floor the same way, within it, or beyond it the other way. */
export type OptimisedOutcome = "holds" | "within noise" | "reverses";

export interface SimulatedPairResult extends MeasuredResult {
  method: "simulation";
  /** CodSpeed's estimate of the cycles one run takes, in its own scaled units, with optimisation off. */
  cycles: { a: number; b: number };
  instructions: { a: number; b: number };
  /** Measured again with optimisation on, for a change beyond the floor: B/A at its steady state, why it had none, so is judged with optimisation off, or why it failed. */
  optimised?: { ratio: number; outcome: OptimisedOutcome } | { unsteady: string } | { failure: string };
}

export interface WallClockPairResult extends MeasuredResult {
  method: "wall clock";
  /** Each round's time per run for A, A′ and B, in nanoseconds, pooled across processes. */
  rounds: Round[];
  /** A′'s time over A's: how far the same code measures apart. */
  aa: Estimate;
  /** B/A over each process's own rounds, for the processes that measured a whole cycle. */
  processRatios: number[];
  /** Whether a process's own B/A disagrees with the pooled rounds, making the pair inconclusive. */
  processesDisagree: boolean;
  /** Whether fewer processes measured a whole cycle than a verdict needs, making the pair inconclusive. */
  tooFewProcesses: boolean;
  interaction: boolean;
  nanoseconds: { a: Estimate; b: Estimate };
}

export type PairResult = WallClockPairResult | SimulatedPairResult;

export interface Comparison {
  schemaVersion: typeof SCHEMA_VERSION;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  floor: number;
  budgetSeconds: number;
  processes: number;
  /** The first wall clock process's seed for shuffling the sides and the pairs. Each later process adds one, so `--seed` with it replays the order. */
  firstSeed: number;
  failedProcesses: FailedProcess[];
  /** Runtimes the change needs that aren't installed, so weren't measured. */
  notInstalled: RuntimeName[];
  /** Harness modules that don't load against the base, so the base ran its own copy of them. */
  ownCopies?: string[];
  /** Why nothing was measured, when nothing was. */
  nothingMeasured?: string;
  /** Set when Node was measured by simulation: the floors, as log ratios, and the valgrind-codspeed version. */
  simulation?: { floor: number; optimisedFloor: number; valgrind: string };
  runtimes: { name: RuntimeName; method: Method; version: string; machine: Machine }[];
  pairs: PairResult[];
  unpaired: (Unpaired & { runtime: RuntimeName })[];
}

export interface ComparisonContext {
  base: Comparison["base"];
  head: Comparison["head"];
  floor: number;
  budgetSeconds: number;
  processes: number;
  firstSeed: number;
  failedProcesses: FailedProcess[];
  notInstalled: RuntimeName[];
  ownCopies?: string[];
  nothingMeasured?: string;
}

const exactly = (value: number): Estimate => ({ estimate: value, low: value, high: value });

const asRatio = ({ estimate, low, high }: Estimate): Estimate => ({
  estimate: Math.exp(estimate),
  low: Math.exp(low),
  high: Math.exp(high)
});

function nanosecondsOf(rounds: Round[], side: "a" | "b"): Estimate {
  const { estimate, low, high } = meanInterval(rounds.map((round) => round[side]));
  return { estimate, low, high };
}

function pooled(pairs: MeasuredPair[]): MeasuredPair {
  const heaps = pairs.flatMap(({ heap }) => (heap ? [heap] : []));
  return {
    ...pairs[0],
    rounds: pairs.flatMap(({ rounds }) => wholeCycles(rounds, CYCLE.length)),
    ...(heaps.length > 0 && {
      heap: {
        a: heaps.reduce((sum, { a }) => sum + a, 0) / heaps.length,
        b: heaps.reduce((sum, { b }) => sum + b, 0) / heaps.length
      }
    })
  };
}

/**
 * Pools each pair's whole cycles of rounds across the processes of a runtime,
 * and classifies it. The pooled rounds are treated as one sample, so a verdict
 * also needs two processes, or the one asked for, to have measured a whole
 * cycle, and each process that did to agree with it. A pair no process
 * measured a whole cycle of is unmeasured.
 */
export function analyse(results: WorkerResult[], context: ComparisonContext, simulation?: SimulationResult): Comparison {
  const byRuntime = Map.groupBy(results, ({ runtime }) => runtime);
  const processesNeeded = Math.min(context.processes, PROCESSES_FOR_A_VERDICT);
  const pairs: PairResult[] = [];
  const unpaired: Comparison["unpaired"] = [];
  for (const [runtime, processes] of byRuntime) {
    const byKey = Map.groupBy(
      processes.flatMap(({ pairs }) => pairs),
      ({ subject, scenario }) => pairKey(subject, scenario)
    );
    for (const measured of byKey.values()) {
      const { subject, scenario, shortStream, rounds, counts, heap } = pooled(measured);
      if (rounds.length === 0) {
        unpaired.push({ subject, scenario, reason: "unmeasured", detail: "the budget ran out before a whole cycle of its rounds", runtime });
        continue;
      }
      const { verdict, ba, aa, processes: processEstimates, disagreement, tooFewProcesses } = judge(
        measured.map(({ rounds }) => rounds),
        context.floor,
        CYCLE.length,
        processesNeeded
      );
      const band = noiseBand(aa, context.floor);
      pairs.push({
        method: "wall clock",
        runtime,
        subject,
        scenario,
        shortStream,
        rounds,
        ratio: asRatio(ba),
        aa: asRatio(aa),
        band: { low: Math.exp(band.low), high: Math.exp(band.high) },
        verdict,
        processRatios: processEstimates.map(Math.exp),
        processesDisagree: disagreement,
        tooFewProcesses,
        interaction: interactionBeyondNoise(aa, context.floor),
        nanoseconds: { a: nanosecondsOf(rounds, "a"), b: nanosecondsOf(rounds, "b") },
        counts,
        ...(heap && { heap })
      });
    }
    const seen = new Set<string>();
    for (const item of processes.flatMap(({ unpaired }) => unpaired)) {
      const key = `${pairKey(item.subject, item.scenario ?? "")}\u0000${item.reason}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unpaired.push({ ...item, runtime });
    }
  }
  const runtimes: Comparison["runtimes"] = [...byRuntime].map(([name, [{ version, machine }]]) => ({ name, method: "wall clock", version, machine }));
  if (simulation) {
    pairs.unshift(...simulation.pairs.map((pair) => simulated(pair, simulation)));
    unpaired.unshift(...simulation.unpaired.map((item) => ({ ...item, runtime: SIMULATED_RUNTIME })));
    runtimes.unshift({ name: SIMULATED_RUNTIME, method: "simulation", version: simulation.version, machine: simulation.machine });
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    ...context,
    ...(simulation && { simulation: { floor: simulation.floor, optimisedFloor: simulation.optimisedFloor, valgrind: simulation.valgrind } }),
    runtimes,
    pairs,
    unpaired
  };
}

const SIMULATED_RUNTIME: RuntimeName = "node";

function optimisedOutcome(logRatio: number, optimisedLogRatio: number, optimisedFloor: number): OptimisedOutcome {
  if (Math.abs(optimisedLogRatio) <= optimisedFloor) return "within noise";
  return Math.sign(optimisedLogRatio) === Math.sign(logRatio) ? "holds" : "reverses";
}

function optimisedResult(optimised: NonNullable<SimulatedPair["optimised"]>, unoptimised: number, optimisedFloor: number): NonNullable<SimulatedPairResult["optimised"]> {
  if ("failure" in optimised) return { failure: optimised.failure };
  if (optimised.unsteady) return { unsteady: optimised.unsteady };
  const optimisedLogRatio = logRatio(optimised);
  return { ratio: Math.exp(optimisedLogRatio), outcome: optimisedOutcome(unoptimised, optimisedLogRatio, optimisedFloor) };
}

function simulated(pair: SimulatedPair, { floor, optimisedFloor }: SimulationResult): SimulatedPairResult {
  const { subject, scenario, shortStream, cost, optimised, counts, heap } = pair;
  const unoptimised = logRatio(cost);
  return {
    method: "simulation",
    runtime: SIMULATED_RUNTIME,
    subject,
    scenario,
    shortStream,
    ratio: exactly(Math.exp(unoptimised)),
    band: { low: Math.exp(-floor), high: Math.exp(floor) },
    verdict: simulatedVerdict(unoptimised, floor),
    cycles: { a: cost.a.cycles, b: cost.b.cycles },
    instructions: { a: cost.a.instructions, b: cost.b.instructions },
    ...(optimised && { optimised: optimisedResult(optimised, unoptimised, optimisedFloor) }),
    counts,
    ...(heap && { heap })
  };
}

const times = (ratio: number) => `${ratio.toFixed(2)}x`;
const ratioOf = (ratio: number, method: Method) => (method === "simulation" ? simulatedRatio(ratio) : times(ratio));
const interval = ({ low, high }: Band) => `${times(low)}–${times(high)}`;
const PERCENT_DIGITS = 2;
const percent = (fraction: number) => `${Number((fraction * 100).toFixed(PERCENT_DIGITS))}%`;
const runtimeLabel = ({ runtime, method }: PairResult) => (method === "simulation" ? `${runtime}, simulated` : runtime);
const MARKDOWN_SPECIAL = /\\(?=[!-/:-@[-`{-~])|[`*_[\]<>|~&]/g;
const literal = (text: string) => text.replace(MARKDOWN_SPECIAL, "\\$&");

function bytes(value: number): string {
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${value.toFixed(0)} B`;
}

const VERDICT_MARK: Record<Verdict, string> = {
  regressed: "🔺",
  improved: "🟢",
  "within noise": "",
  inconclusive: "❔"
};

function counterChanges(pairs: PairResult[]): string {
  const changes = pairs.flatMap(({ scenario, counts: { a, b } }) => [
    ...(a.outputChunks === b.outputChunks ? [] : [`${literal(scenario)}: chunks ${a.outputChunks} → ${b.outputChunks}`]),
    ...(a.peakHeld === b.peakHeld ? [] : [`${literal(scenario)}: held ${a.peakHeld} → ${b.peakHeld}`])
  ]);
  return changes.length === 0 ? "unchanged" : changes.join("; ");
}

function allocation(pairs: PairResult[]): string {
  const measured = pairs.filter(({ heap }) => heap && heap.a > 0 && heap.b > 0);
  if (measured.length === 0) return "–";
  return times(geometricMean(measured.map(({ heap }) => heap!.b / heap!.a)));
}

function summaryRow(subject: string, pairs: PairResult[]): string {
  const ordered = pairs.toSorted((x, y) => x.ratio.estimate - y.ratio.estimate);
  const [lowest, highest] = [ordered[0], ordered.at(-1)!];
  const marks = [...new Set(pairs.map(({ verdict }) => VERDICT_MARK[verdict]).filter(Boolean))].join("");
  const ratio = (value: number) => ratioOf(value, pairs[0].method);
  return `| ${marks ? `${marks} ` : ""}${literal(subject)} | ${runtimeLabel(pairs[0])} | ${ratio(geometricMean(pairs.map(({ ratio }) => ratio.estimate)))} | ${ratio(lowest.ratio.estimate)} (${literal(lowest.scenario)}) – ${ratio(highest.ratio.estimate)} (${literal(highest.scenario)}) | ${allocation(pairs)} | ${counterChanges(pairs)} |`;
}

function mixedAcrossRuntimes(pairs: PairResult[]): string[] {
  return [...Map.groupBy(pairs, ({ subject }) => subject)].flatMap(([subject, results]) => {
    const improvedOn = [...new Set(results.filter(({ verdict }) => verdict === "improved").map(({ runtime }) => runtime))];
    const regressedOn = [...new Set(results.filter(({ verdict }) => verdict === "regressed").map(({ runtime }) => runtime))];
    const differs = improvedOn.some((runtime) => !regressedOn.includes(runtime)) || regressedOn.some((runtime) => !improvedOn.includes(runtime));
    return improvedOn.length > 0 && regressedOn.length > 0 && differs
      ? [`- ${literal(subject)}: improves on ${improvedOn.join(", ")}, regresses on ${regressedOn.join(", ")}`]
      : [];
  });
}

function optimisedDetail(optimised: SimulatedPairResult["optimised"]): string {
  if (!optimised) return "";
  if ("failure" in optimised) return `; optimised, the simulation failed (${literal(optimised.failure.split("\n")[0])})`;
  if ("unsteady" in optimised) return `; optimised, no steady state (${literal(optimised.unsteady)}), so judged unoptimised`;
  return `; optimised ${ratioOf(optimised.ratio, "simulation")}, ${OPTIMISED_OUTCOME_TEXT[optimised.outcome]}`;
}

const OPTIMISED_OUTCOME_TEXT: Record<OptimisedOutcome, string> = {
  holds: "holds",
  "within noise": "within noise, so it may matter less once optimised",
  reverses: "reverses"
};

function regressionDetail(pair: PairResult): string {
  if (pair.method === "simulation") return `${ratioOf(pair.ratio.estimate, "simulation")} unoptimised${optimisedDetail(pair.optimised)}`;
  return `${times(pair.ratio.estimate)} (${interval(pair.ratio)}), A/A′ band ${interval(pair.band)}`;
}

/** The PR-ready summary: hotspots first, then a row per subject and runtime. */
export function markdown(comparison: Comparison): string {
  const { pairs, unpaired, base, head, floor } = comparison;
  const tally = (wanted: Verdict) => pairs.filter(({ verdict }) => verdict === wanted).length;
  const heading = `### Performance: \`${head.ref}\` against \`${base.ref}\``;
  if (comparison.nothingMeasured) return `${heading}\n\n${comparison.nothingMeasured}\n`;
  const wallClock = comparison.runtimes.filter(({ method }) => method === "wall clock");
  const { simulation } = comparison;
  const lines = [
    heading,
    "",
    `${pairs.length} subject × scenario × runtime pairs: ${tally("regressed")} regressed, ${tally("improved")} improved, ${tally("within noise")} within noise, ${tally("inconclusive")} inconclusive.`,
    "",
    ...(simulation
      ? [
          `**Simulated** on Node (valgrind-codspeed ${simulation.valgrind}), each side and scenario in its own process, with optimisation off: floor ±${percent(Math.expm1(simulation.floor))}. A change beyond it is simulated again with optimisation on, after two warm-up lengths long enough for V8 to optimise it, floor ±${percent(Math.expm1(simulation.optimisedFloor))}. One whose cost or B/A still moves between the two is judged unoptimised.`,
          ""
        ]
      : []),
    ...(wallClock.length > 0
      ? [
          `**Wall clock** on ${wallClock.map(({ name }) => name).join(", ")}: noise floor ±${percent(Math.expm1(floor))}, ${comparison.processes} process(es) per runtime, ${comparison.budgetSeconds} s budget, first seed ${comparison.firstSeed}.`,
          ""
        ]
      : []),
    ...(wallClock.length > 0 && comparison.processes < 2 ? [ONE_PROCESS_WARNING, ""] : []),
    ...(comparison.runtimes.length > 0
      ? [
          comparison.runtimes
            .map(({ name, method, version, machine }) =>
              method === "simulation"
                ? `${name} ${version}, simulated on ${machine.arch}`
                : `${name} ${version} on ${literal(machine.cpu)} (${machine.cores} cores, ${machine.arch})`
            )
            .join("; "),
          ""
        ]
      : [])
  ];

  if (comparison.notInstalled.length > 0) {
    lines.push(
      `**Not measured on ${comparison.notInstalled.join(", ")}**: not installed here, though this change is measured on every runtime. Install and run again, or say why it doesn't matter for this change.`,
      ""
    );
  }

  if (comparison.ownCopies) {
    lines.push(
      "**Measured with the base's own harnesses**: these don't load against the base, so the base ran its own copy of each, and any change to them is counted as a change in cost:",
      "",
      ...comparison.ownCopies.map((module) => `- ${literal(module)}`),
      ""
    );
  }

  if (comparison.failedProcesses.length > 0) {
    lines.push(
      "**Processes that failed**, so their rounds are missing:",
      "",
      ...comparison.failedProcesses.map(({ runtime, process, detail }) => `- ${runtime}, process ${process}: ${literal(detail)}`),
      ""
    );
  }

  const regressions = pairs.filter(({ verdict }) => verdict === "regressed").toSorted((x, y) => y.ratio.estimate - x.ratio.estimate);
  lines.push("**Regressions beyond noise**", "");
  if (regressions.length === 0) lines.push("None.");
  for (const pair of regressions) lines.push(`- ${literal(pair.subject)}, ${literal(pair.scenario)}, ${runtimeLabel(pair)}: ${regressionDetail(pair)}`);
  lines.push("");

  const wallClockPairs = pairs.filter((pair): pair is WallClockPairResult => pair.method === "wall clock");
  const disagreeing = wallClockPairs.filter(({ processesDisagree }) => processesDisagree);
  if (disagreeing.length > 0) {
    lines.push(
      "**Processes disagree**, so these are inconclusive: a side may have run slow or fast throughout one process",
      "",
      ...disagreeing.map(
        (pair) => `- ${literal(pair.subject)}, ${literal(pair.scenario)}, ${pair.runtime}: B/A ${times(pair.ratio.estimate)} pooled, ${pair.processRatios.map(times).join(", ")} by process`
      ),
      ""
    );
  }

  const mixed = mixedAcrossRuntimes(pairs);
  if (mixed.length > 0) lines.push("**Mixed across runtimes**", "", ...mixed, "");

  const interacting = wallClockPairs.filter(({ interaction }) => interaction);
  if (interacting.length > 0) {
    lines.push(
      "**A and A′ measured apart beyond noise**, so the two sides may affect each other in one process:",
      "",
      ...interacting.map((pair) => `- ${literal(pair.subject)}, ${literal(pair.scenario)}, ${pair.runtime}: A′/A ${times(pair.aa.estimate)} (${interval(pair.aa)})`),
      ""
    );
  }

  lines.push(
    "| Subject | Runtime | B/A, geometric mean | Range | Allocation B/A | Work counters |",
    "| --- | --- | --- | --- | --- | --- |"
  );
  for (const [, results] of Map.groupBy(pairs, ({ subject, runtime, method }) => `${subject}\u0000${runtime}\u0000${method}`)) {
    lines.push(summaryRow(results[0].subject, results));
  }

  const unmeasured = unpaired.filter(({ reason }) => reason === "unmeasured");
  const notCompared = unpaired.filter(({ reason }) => reason !== "unmeasured");
  if (notCompared.length > 0) {
    lines.push("", "**Not compared**", "");
    for (const { subject, scenario, reason, detail, runtime } of notCompared) {
      lines.push(`- ${literal(subject)}${scenario ? `, ${literal(scenario)}` : ""}, ${runtime}: ${reason}${detail ? ` (${literal(detail.split("\n")[0])})` : ""}`);
    }
  }
  const tooFewProcesses = wallClockPairs.filter((pair) => pair.tooFewProcesses);
  if (tooFewProcesses.length > 0) {
    lines.push(
      "",
      `**${tooFewProcesses.length} pair(s) measured in only one process**, so inconclusive: one process can't decide a verdict alone. Raise \`--budget\`, or narrow with \`--subjects\`.`
    );
  }
  if (unmeasured.length > 0) {
    lines.push("", `**${unmeasured.length} pair(s) unmeasured**: the budget ran out before a whole cycle of their rounds. Raise \`--budget\`, or narrow with \`--subjects\`.`);
  }
  return lines.join("\n") + "\n";
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[character]!);

const INLINE_TOKEN = /\\([!-/:-@[-`{-~])|`([^`]*)`|\*\*|([^\\`*]+|[\\*])/g;

function inlineHtml(text: string): string {
  let strong = false;
  return text.replace(INLINE_TOKEN, (token, escaped: string | undefined, code: string | undefined, plain: string | undefined) => {
    if (escaped !== undefined) return escapeHtml(escaped);
    if (code !== undefined) return `<code>${escapeHtml(code)}</code>`;
    if (plain !== undefined) return escapeHtml(plain);
    strong = !strong;
    return strong ? "<strong>" : "</strong>";
  });
}

const TABLE_CELL_DELIMITER = " | ";
const cellsOf = (row: string) => row.trim().replace(/^\| /, "").replace(/ \|$/, "").split(TABLE_CELL_DELIMITER);

function blockHtml(block: string): string {
  const lines = block.split("\n");
  if (block.startsWith("#")) return `<h2>${inlineHtml(block.replace(/^#+ /, ""))}</h2>`;
  if (block.startsWith("- ")) return `<ul>${lines.map((line) => `<li>${inlineHtml(line.slice(2))}</li>`).join("")}</ul>`;
  if (block.startsWith("|")) {
    const [header, , ...rows] = lines;
    const row = (line: string, cell: "th" | "td") => `<tr>${cellsOf(line).map((text) => `<${cell}>${inlineHtml(text)}</${cell}>`).join("")}</tr>`;
    return `<div class="scroll"><table><thead>${row(header, "th")}</thead><tbody>${rows.map((line) => row(line, "td")).join("")}</tbody></table></div>`;
  }
  return `<p>${inlineHtml(block)}</p>`;
}

/** The markdown summary as HTML, for the subset `markdown` writes: headings, paragraphs, lists, tables, bold and code. */
function summaryHtml(summary: string): string {
  return summary.trim().split(/\n{2,}/).map(blockHtml).join("\n");
}

const RATIO_WIDTH = 240;
const TIME_WIDTH = 120;
const MARK_HEIGHT = 24;
const PLOT_INSET = 6;
const AXIS_HEIGHT = 14;
const BAR_HEIGHT = 8;
const BAR_GAP = 2;
const SIDE_COLOURS = { a: "#1f77b4", b: "#ff7f0e" };
const VERDICT_COLOURS: Record<Verdict, string> = { regressed: "#d62728", improved: "#2ca02c", "within noise": "#555", inconclusive: "#555" };

const formatNs = (ns: number) => (ns >= 1e6 ? `${(ns / 1e6).toFixed(2)} ms` : ns >= 1e3 ? `${(ns / 1e3).toFixed(2)} µs` : `${ns.toFixed(0)} ns`);

const svg = (width: number, height: number, title: string, body: string) =>
  `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img"><title>${escapeHtml(title)}</title>${body}</svg>`;

function ratioScale(results: PairResult[]) {
  const extremes = results.flatMap(({ ratio, band }) => [ratio.low, ratio.high, band.low, band.high]);
  const span = Math.max(1.05, ...extremes.map((value) => Math.max(value, 1 / value)));
  const x = (value: number) => PLOT_INSET + ((Math.log(value) / Math.log(span) + 1) / 2) * (RATIO_WIDTH - 2 * PLOT_INSET);
  return { span, x };
}

function ratioAxis({ span, x }: ReturnType<typeof ratioScale>): string {
  const baseline = AXIS_HEIGHT - 3;
  return svg(
    RATIO_WIDTH,
    AXIS_HEIGHT,
    `B/A from ${times(1 / span)} to ${times(span)}`,
    `<text x="${x(1 / span)}" y="${baseline}" font-size="11">${times(1 / span)}</text>
      <text x="${x(1)}" y="${baseline}" font-size="11" text-anchor="middle">1.00x</text>
      <text x="${x(span)}" y="${baseline}" font-size="11" text-anchor="end">${times(span)}</text>`
  );
}

function ratioMarks(pair: PairResult, x: (value: number) => number): string {
  const middle = MARK_HEIGHT / 2;
  const [low, high, estimate] = [x(pair.ratio.low), x(pair.ratio.high), x(pair.ratio.estimate)];
  const colour = VERDICT_COLOURS[pair.verdict];
  return svg(
    RATIO_WIDTH,
    MARK_HEIGHT,
    pair.method === "simulation"
      ? `B/A ${ratioOf(pair.ratio.estimate, "simulation")} simulated, floor ${interval(pair.band)}`
      : `B/A ${times(pair.ratio.estimate)} (${interval(pair.ratio)}), A/A′ band ${interval(pair.band)}`,
    `<rect x="${x(pair.band.low)}" y="3" width="${x(pair.band.high) - x(pair.band.low)}" height="${MARK_HEIGHT - 6}" fill="#e8e8e8" />
      <line x1="${x(1)}" x2="${x(1)}" y1="0" y2="${MARK_HEIGHT}" stroke="#999" stroke-dasharray="3 3" />
      <path d="M${low} ${middle}H${high}M${low} ${middle - 5}V${middle + 5}M${high} ${middle - 5}V${middle + 5}" stroke="${colour}" stroke-width="2" fill="none" />
      <circle cx="${estimate}" cy="${middle}" r="4" fill="${colour}" />`
  );
}

const formatCycles = (cycles: number) => `${(cycles / 1e6).toFixed(1)} M`;

function costOf(pair: PairResult): { a: Estimate; b: Estimate } {
  if (pair.method === "wall clock") return pair.nanoseconds;
  return { a: exactly(pair.cycles.a), b: exactly(pair.cycles.b) };
}

const formatCost = (pair: PairResult, value: number) => (pair.method === "simulation" ? formatCycles(value) : formatNs(value));

function timeMarks(pair: PairResult, x: (value: number) => number): string {
  const cost = costOf(pair);
  const bars = (["a", "b"] as const).map((side, offset) => {
    const { estimate, low, high } = cost[side];
    const top = (MARK_HEIGHT - 2 * BAR_HEIGHT - BAR_GAP) / 2 + offset * (BAR_HEIGHT + BAR_GAP);
    return `<rect x="0" y="${top}" width="${x(estimate)}" height="${BAR_HEIGHT}" fill="${SIDE_COLOURS[side]}" /><path d="M${x(low)} ${top + BAR_HEIGHT / 2}H${x(high)}" stroke="#333" />`;
  });
  return svg(TIME_WIDTH, MARK_HEIGHT, `A ${formatCost(pair, cost.a.estimate)}, B ${formatCost(pair, cost.b.estimate)}`, bars.join(""));
}

function optimisedCell(pair: PairResult): string {
  if (pair.method === "wall clock" || !pair.optimised) return "–";
  if ("failure" in pair.optimised) return `<span title="${escapeHtml(pair.optimised.failure)}">failed</span>`;
  if ("unsteady" in pair.optimised) return `<span title="${escapeHtml(pair.optimised.unsteady)}">no steady state</span>`;
  return `${ratioOf(pair.optimised.ratio, "simulation")}<br><small>${pair.optimised.outcome}</small>`;
}

function scenarioTable(results: PairResult[]): string {
  const scale = ratioScale(results);
  const longest = (method: Method) =>
    Math.max(...results.filter((pair) => pair.method === method).flatMap((pair) => Object.values(costOf(pair)).map(({ high }) => high)));
  const longestOf = { "wall clock": longest("wall clock"), simulation: longest("simulation") };
  const scaleFor = (pair: PairResult) => (value: number) => (Math.max(0, value) / longestOf[pair.method]) * (TIME_WIDTH - PLOT_INSET);
  const row = (pair: PairResult) => `<td>${runtimeLabel(pair)}</td>
        <td>${ratioMarks(pair, scale.x)}</td>
        <td class="figure">${ratioOf(pair.ratio.estimate, pair.method)}<br><small>${pair.method === "simulation" ? "simulated" : interval(pair.ratio)}</small><br><span style="color:${VERDICT_COLOURS[pair.verdict]}">${pair.verdict}</span></td>
        <td class="figure">${optimisedCell(pair)}</td>
        <td>${timeMarks(pair, scaleFor(pair))}</td>
        <td class="figure">${formatCost(pair, costOf(pair).a.estimate)} → ${formatCost(pair, costOf(pair).b.estimate)}</td>
        <td class="figure">${pair.heap ? `${bytes(pair.heap.a)} → ${bytes(pair.heap.b)}` : "–"}</td>
        <td class="figure">${pair.counts.a.outputChunks} → ${pair.counts.b.outputChunks}</td>
        <td class="figure">${pair.counts.a.peakHeld} → ${pair.counts.b.peakHeld}</td>
        <td class="figure">${pair.method === "wall clock" ? pair.rounds.length : "–"}</td>`;
  const groups = [...Map.groupBy(results, ({ scenario }) => scenario)].map(
    ([scenario, pairs]) => `<tbody>${pairs
      .map(
        (pair, index) =>
          `<tr>${index === 0 ? `<th scope="rowgroup" rowspan="${pairs.length}" class="scenario">${escapeHtml(scenario)}</th>` : ""}${row(pair)}</tr>`
      )
      .join("")}</tbody>`
  );
  return `<div class="scroll"><table>
      <thead><tr>
        <th>Scenario</th>
        <th>Runtime</th>
        <th>B/A, over the shaded A/A′ band or simulation floor${ratioAxis(scale)}</th>
        <th>B/A</th>
        <th>Simulated B/A, optimised</th>
        <th>Per run: time, or simulated cycles, of <span style="color:${SIDE_COLOURS.a}">A</span> and <span style="color:${SIDE_COLOURS.b}">B</span></th>
        <th>A → B</th>
        <th>Allocation A → B</th>
        <th>Output chunks A → B</th>
        <th>Peak held A → B</th>
        <th>Rounds</th>
      </tr></thead>
      ${groups.join("")}
    </table></div>`;
}

/** A page with the summary, then a table per subject: for each scenario, a row per runtime with B/A and its interval over the shaded A/A′ band. */
export function html(comparison: Comparison): string {
  const sections = [...Map.groupBy(comparison.pairs, ({ subject }) => subject)].map(
    ([title, results]) => `<section>
      <h2>${escapeHtml(title)}</h2>
      ${scenarioTable(results)}
    </section>`
  );
  const summary = markdown(comparison).replace(/^#[^\n]*\n+/, "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>bench:compare — ${escapeHtml(comparison.head.ref)} against ${escapeHtml(comparison.base.ref)}</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 1600px; margin: 0 auto; padding: 20px; background: #f5f5f5; color: #333; }
    header, section { background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px; box-shadow: 0 2px 4px rgba(0,0,0,0.1); }
    h1 { margin: 0 0 10px 0; }
    h2 { margin-top: 0; font-size: 18px; }
    .meta { color: #666; font-size: 14px; }
    .scroll { overflow-x: auto; }
    table { border-collapse: collapse; font-size: 13px; margin-top: 10px; }
    td, th { padding: 4px 10px; text-align: left; vertical-align: middle; }
    thead th { vertical-align: bottom; border-bottom: 1px solid #ccc; }
    tbody { border-bottom: 1px solid #ddd; }
    header td { border-bottom: 1px solid #eee; }
    th.scenario { font-weight: normal; min-width: 12em; max-width: 24em; }
    td.figure { white-space: nowrap; }
    svg { display: block; }
    code { font-size: 12px; background: #f0f0f0; padding: 1px 4px; border-radius: 3px; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(comparison.head.ref)} (B) against ${escapeHtml(comparison.base.ref)} (A)</h1>
    <div class="meta">B ${escapeHtml(comparison.head.sha)}, A ${escapeHtml(comparison.base.sha)} · ${comparison.runtimes.map(({ name, version, machine }) => `${name} ${version}, ${escapeHtml(machine.cpu)}`).join(" · ")}</div>
    ${summaryHtml(summary)}
  </header>
  ${sections.join("\n")}
</body>
</html>
`;
}
