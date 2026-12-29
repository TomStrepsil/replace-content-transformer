import { markdown, type Comparison, type OptimisedOutcome, type PairResult, type SimulatedPairResult, type WallClockPairResult } from "./report.ts";
import type { RuntimeName } from "./runtime.ts";

export interface GateConfig {
  /** The largest simulated slowdown on Node a PR may make, as a fraction: with optimisation on, where a change was simulated with it on. */
  simulationThreshold: number;
  /** The slowdowns on Bun and Deno, by wall clock, worth reporting when clear of the A/A′ band. They never block. */
  wallClock: { threshold: number; shortStreamThreshold: number };
}

export interface GateResult {
  failed: boolean;
  /** Regressions that fail the PR unless it accepts them. */
  blocking: PairResult[];
  /** Improvements that optimisation on measures slower than `simulationThreshold`, but within the optimised floor, so they pass. */
  improvedWithinOptimisedFloor: SimulatedPairResult[];
  /** Pairs that found no steady state with optimisation on, so were judged with it off. */
  unsteady: SimulatedPairResult[];
  /** Wall clock regressions beyond their thresholds, shown but not blocking. */
  reported: WallClockPairResult[];
  /** Why the gate couldn't judge everything it needed to. */
  unjudged: string[];
}

type Unjudged = Comparison["unpaired"][number];

const UNJUDGED_REASONS = new Set<Unjudged["reason"]>(["unmeasured", "invalid"]);

const percent = (fraction: number) => `${Number((fraction * 100).toFixed(2))}%`;
const times = (ratio: number) => `${ratio.toFixed(3)}x`;

const optimisedReading = (pair: SimulatedPairResult) => (pair.optimised && "ratio" in pair.optimised ? pair.optimised : undefined);

const isUnsteady = (pair: PairResult): pair is SimulatedPairResult => pair.method === "simulation" && !!pair.optimised && "unsteady" in pair.optimised;

function slowerThanThreshold(pair: SimulatedPairResult, config: GateConfig): boolean {
  if (pair.verdict !== "regressed" && pair.verdict !== "improved") return false;
  return (optimisedReading(pair)?.ratio ?? pair.ratio.estimate) - 1 > config.simulationThreshold;
}

const improvesWithinOptimisedFloor = (pair: SimulatedPairResult) => pair.verdict === "improved" && optimisedReading(pair)?.outcome === "within noise";

const wallClockThreshold = (pair: WallClockPairResult, config: GateConfig) =>
  pair.shortStream ? config.wallClock.shortStreamThreshold : config.wallClock.threshold;

function wallClockRegressed(pair: WallClockPairResult, config: GateConfig): boolean {
  return pair.verdict === "regressed" && pair.ratio.estimate - 1 > wallClockThreshold(pair, config);
}

const wallClockRegressions = (comparison: Comparison, config: GateConfig) =>
  comparison.pairs
    .filter((pair): pair is WallClockPairResult => pair.method === "wall clock" && pair.runtime !== "node" && wallClockRegressed(pair, config))
    .toSorted((x, y) => y.ratio.estimate - x.ratio.estimate);

const slowestPlausible = (pair: WallClockPairResult) => Math.max(pair.ratio.high, ...pair.processRatios);

function mayHideWallClockRegression(pair: WallClockPairResult, config: GateConfig): boolean {
  return pair.verdict === "inconclusive" && slowestPlausible(pair) - 1 > wallClockThreshold(pair, config);
}

const optimisedFailure = (pair: PairResult) => (pair.method === "simulation" && pair.optimised && "failure" in pair.optimised ? pair.optimised.failure : undefined);

const OUTCOME_TEXT: Record<OptimisedOutcome, string> = { holds: "holds", reverses: "reverses it", "within noise": "is within its floor" };

function optimisedText(optimised: SimulatedPairResult["optimised"]): string {
  if (!optimised) return "not simulated with optimisation on";
  if ("failure" in optimised) return `simulating with optimisation on failed ${optimised.failure}`;
  if ("unsteady" in optimised) return `no steady state with optimisation on (${optimised.unsteady}), so judged with it off`;
  return `${times(optimised.ratio)} with optimisation on, which ${OUTCOME_TEXT[optimised.outcome]}`;
}

const beyondWallClockThresholds = ({ wallClock }: GateConfig) =>
  `beyond ${percent(wallClock.threshold)} (${percent(wallClock.shortStreamThreshold)} for short streams), clear of the A/A′ band`;

function lineFor(pair: PairResult): string {
  const where = `${pair.subject}, ${pair.scenario}, ${pair.runtime}`;
  if (pair.method === "wall clock") return `- ${where}: ${times(pair.ratio.estimate)} (${times(pair.ratio.low)}–${times(pair.ratio.high)}), by wall clock`;
  return `- ${where}: ${times(pair.ratio.estimate)} simulated, ${optimisedText(pair.optimised)}`;
}

/**
 * Fails on a simulated Node change that optimisation on measures as a
 * slowdown above `simulationThreshold`, or optimisation off where it wasn't
 * simulated with it on or found no steady state there, unless optimisation off
 * measures it as an improvement and on puts it within the optimised floor, and
 * on anything Node couldn't be judged on. Bun and Deno, by wall clock, only
 * report. A PR that accepts its regressions passes, with them listed, but
 * nothing passes unjudged.
 */
export function gate(comparison: Comparison, config: GateConfig, { accepted }: { accepted: boolean }): GateResult & { summary: string } {
  const blocks = (runtime: RuntimeName) => runtime === "node";
  const simulatedSlower = comparison.pairs.filter((pair): pair is SimulatedPairResult => pair.method === "simulation" && slowerThanThreshold(pair, config));
  const improvedWithinOptimisedFloor = simulatedSlower.filter(improvesWithinOptimisedFloor);
  const unsteady = comparison.pairs.filter(isUnsteady);
  const blocking = simulatedSlower.filter((pair) => !improvesWithinOptimisedFloor(pair)).toSorted((x, y) => y.ratio.estimate - x.ratio.estimate);
  const reported = wallClockRegressions(comparison, config);

  const unjudged = [
    ...comparison.notInstalled.filter(blocks).map((runtime) => `${runtime} isn't installed, so wasn't measured`),
    ...(comparison.pairs.some((pair) => pair.runtime === "node" && pair.method === "wall clock")
      ? ["Node was measured by wall clock, not simulation, so its figures can't be relied on"]
      : []),
    ...comparison.pairs.flatMap((pair) => {
      const failure = optimisedFailure(pair);
      return failure ? [`${pair.subject}, ${pair.scenario}, ${pair.runtime}: simulating with optimisation on failed ${failure}`] : [];
    }),
    ...comparison.failedProcesses.filter(({ runtime }) => blocks(runtime)).map(({ runtime, process, detail }) => `${runtime} process ${process} failed: ${detail}`),
    ...comparison.unpaired
      .filter(({ reason, runtime }) => UNJUDGED_REASONS.has(reason) && blocks(runtime))
      .map(({ subject, scenario, runtime, reason, detail }) => `${subject}${scenario ? `, ${scenario}` : ""}, ${runtime}: ${reason}${detail ? ` (${detail.split("\n")[0]})` : ""}`)
  ];
  const failed = unjudged.length > 0 || (blocking.length > 0 && !accepted);

  const lines = ["### Performance gate", ""];
  const limit = `Node simulated more than ${percent(config.simulationThreshold)} slower with optimisation on, or with it off where it wasn't simulated with it on or found no steady state there, other than an improvement that optimisation on puts within its floor`;
  if (blocking.length === 0) lines.push(`✅ No regression: ${limit}.`);
  else {
    lines.push(
      accepted
        ? `⚠️ ${blocking.length} regression(s), accepted at this commit by the Performance accepted workflow. The PR summary should say why. ${limit}:`
        : `❌ ${blocking.length} regression(s). If the PR accepts them on purpose, say why in its summary, and a maintainer can accept them with \`gh workflow run performance-accepted.yml -f pr=<number>\`. ${limit}:`,
      "",
      ...blocking.map(lineFor)
    );
  }
  if (improvedWithinOptimisedFloor.length > 0) {
    lines.push(
      "",
      `ℹ️ ${improvedWithinOptimisedFloor.length} improvement(s) passed, though optimisation on measures them more than ${percent(config.simulationThreshold)} slower, since that is within its floor:`,
      "",
      ...improvedWithinOptimisedFloor.map(lineFor)
    );
  }
  if (unsteady.length > 0) {
    lines.push(
      "",
      `ℹ️ ${unsteady.length} pair(s) judged with optimisation off, which repeats far inside its floor, since with it on a side's cost didn't settle, or B/A differed between two warm-up lengths:`,
      "",
      ...unsteady.map(lineFor)
    );
  }
  if (comparison.ownCopies) {
    lines.push(
      "",
      `⚠️ The base ran its own copy of ${comparison.ownCopies.map((module) => `\`${module}\``).join(", ")}, since this checkout's don't load against it, so a change to those harnesses shows in their subjects' pairs as a change in cost.`
    );
  }
  if (reported.length > 0) {
    lines.push("", `Bun and Deno, by wall clock, don't block. ${reported.length} regression(s) ${beyondWallClockThresholds(config)}:`, "", ...reported.map(lineFor));
  }
  if (unjudged.length > 0) {
    lines.push("", `❌ The gate couldn't judge everything, so it fails:`, "", ...unjudged.map((reason) => `- ${reason}`));
  }
  return { failed, blocking, improvedWithinOptimisedFloor, unsteady, reported, unjudged, summary: `${lines.join("\n")}\n\n${markdown(comparison)}` };
}

/** Bun's and Deno's wall clock regressions beyond their thresholds, above the `bench:compare` summary. None of them fails a PR. */
export function wallClockReport(comparison: Comparison, config: GateConfig): string {
  const regressions = wallClockRegressions(comparison, config);
  const beyond = beyondWallClockThresholds(config);
  const verdict =
    regressions.length === 0 ? `No regression ${beyond}.` : `${regressions.length} regression(s) ${beyond}. They don't block:\n\n${regressions.map(lineFor).join("\n")}`;
  return `### Bun and Deno, by wall clock\n\n${comparison.nothingMeasured ? "" : `${verdict}\n\n`}${markdown(comparison)}`;
}

export interface SameCodeTally {
  /** Wall clock pairs given a verdict other than inconclusive. */
  judged: number;
  /** Judged pairs classified improved or regressed, which is false when both sides are the same code. */
  falseVerdicts: number;
  inconclusive: number;
  /** Inconclusive pairs that may be slower than their threshold. */
  inconclusivePastThreshold: number;
  unpaired: number;
  failedProcesses: number;
}

/** What a comparison of the same code on both sides shows of wall clock's reliability, by runtime. */
export function sameCodeTally(comparison: Comparison, config: GateConfig): Partial<Record<RuntimeName, SameCodeTally>> {
  const tally: Partial<Record<RuntimeName, SameCodeTally>> = {};
  const entryFor = (runtime: RuntimeName) =>
    (tally[runtime] ??= { judged: 0, falseVerdicts: 0, inconclusive: 0, inconclusivePastThreshold: 0, unpaired: 0, failedProcesses: 0 });
  for (const pair of comparison.pairs) {
    if (pair.method !== "wall clock") continue;
    const entry = entryFor(pair.runtime);
    if (pair.verdict === "inconclusive") entry.inconclusive++;
    else entry.judged++;
    if (mayHideWallClockRegression(pair, config)) entry.inconclusivePastThreshold++;
    if (pair.verdict === "regressed" || pair.verdict === "improved") entry.falseVerdicts++;
  }
  for (const { runtime } of comparison.unpaired) entryFor(runtime).unpaired++;
  for (const { runtime } of comparison.failedProcesses) entryFor(runtime).failedProcesses++;
  return tally;
}

export function describeSameCodeTally(
  runtime: string,
  { judged, falseVerdicts, inconclusive, inconclusivePastThreshold, unpaired, failedProcesses }: SameCodeTally
): string {
  return `${runtime}: ${falseVerdicts} false verdict(s) in ${judged} judged pair(s); ${inconclusive} inconclusive (${inconclusivePastThreshold} possibly past the threshold), ${unpaired} unpaired, ${failedProcesses} failed process(es)`;
}
