/**
 * `npm run bench:compare [-- <base-ref>] [options]`
 *
 * Measures the subjects a branch touches against the merge base with
 * `<base-ref>` (default `origin/main`), on each runtime the change needs: Node
 * by simulation in Docker, and Bun and Deno by wall clock, interleaved in each
 * process. See `README.md` in this directory for the options.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildSides, loadSubjects, type Sides } from "./sides.ts";
import { analyse, html, markdown, ONE_PROCESS_WARNING } from "./report.ts";
import { changedFiles, createSourceGraph, measuredChanges, mergeBase, runtimesFor, selectSubjects } from "./select.ts";
import { harnessesFailingOnBaseAlone } from "./subjects/index.ts";
import type { LoadedSubjects, Subject } from "./subjects/types.ts";
import type { SimulationResult } from "./protocol.ts";
import type { RuntimeName } from "./runtime.ts";
import { CYCLE } from "./scheduler.ts";
import { simulateComparison } from "./simulation/compare.ts";
import { dockerCpus } from "./simulation/simulator.ts";
import { measureByWallClock, type WallClockResults } from "./wall-clock.ts";

const RUNTIMES: RuntimeName[] = ["node", "bun", "deno"];
const SECONDS_PER_UNIT: Record<string, number> = { s: 1, m: 60, h: 3600 };
const NS_PER_MS = 1e6;
const MS_PER_SECOND = 1e3;
const SIMULATED_SECONDS_PER_PROCESS = 8;
const SIMULATED_SIDES = 2;
const SIDE_COUNT = 3;
const SECONDS_PER_MINUTE = 60;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    head: { type: "string" },
    all: { type: "boolean", default: false },
    "wall-clock": { type: "boolean", default: false },
    jobs: { type: "string" },
    "simulation-floor": { type: "string", default: "0.005" },
    "optimised-floor": { type: "string", default: "0.02" },
    runtimes: { type: "string" },
    suites: { type: "string" },
    subjects: { type: "string" },
    budget: { type: "string" },
    processes: { type: "string", default: "2" },
    slice: { type: "string", default: "25" },
    "noise-floor": { type: "string", default: "0.02" },
    "min-rounds": { type: "string", default: "6" },
    "max-rounds": { type: "string", default: "24" },
    "no-early-stop": { type: "boolean", default: false },
    seed: { type: "string" },
    json: { type: "string" },
    markdown: { type: "string" },
    html: { type: "string" }
  }
});

function seconds(duration: string): number {
  const match = /^(\d+(?:\.\d+)?)([smh]?)$/.exec(duration);
  if (!match) throw new Error(`--budget ${duration} isn't a duration such as 300s, 5m or 1h`);
  return Number(match[1]) * SECONDS_PER_UNIT[match[2] || "s"];
}

type NumericOption = "slice" | "noise-floor" | "simulation-floor" | "optimised-floor" | "processes" | "jobs" | "min-rounds" | "max-rounds" | "seed";

function numberOption(name: NumericOption, accepts: (value: number) => boolean, description: string): number {
  const given = options[name] as string;
  const value = given.trim() === "" ? NaN : Number(given);
  if (!accepts(value)) throw new Error(`--${name} ${given} isn't ${description}`);
  return value;
}

const positive = (name: NumericOption) => numberOption(name, (value) => Number.isFinite(value) && value > 0, "a number above 0");
const fraction = (name: NumericOption) => numberOption(name, (value) => Number.isFinite(value) && value >= 0, "a number of 0 or more, such as 0.02");
const whole = (name: NumericOption, least: number) =>
  numberOption(name, (value) => Number.isInteger(value) && value >= least, `a whole number of ${least} or more`);

function isInstalled(runtime: RuntimeName): boolean {
  return runtime === "node" || spawnSync(runtime, ["--version"], { stdio: "ignore" }).status === 0;
}

const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const buildRoot = path.join(repoRoot, "test/benchmarks/build");
const reportDirectory = path.join(buildRoot, "compare-report");
const baseRef = positionals[0] ?? "origin/main";
const headRef = options.head;
const base = mergeBase(repoRoot, baseRef, headRef ?? "HEAD");
const head = headRef
  ? execFileSync("git", ["rev-parse", headRef], { cwd: repoRoot, encoding: "utf8" }).trim()
  : `${execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()} + working tree`;
const floor = Math.log1p(fraction("noise-floor"));
const simulationFloor = Math.log1p(fraction("simulation-floor"));
const optimisedFloor = Math.log1p(fraction("optimised-floor"));
const sliceMs = positive("slice");
const processes = whole("processes", 1);
const firstSeed = options.seed ? whole("seed", 0) : randomInt(2 ** 31);
const budgetSeconds = options.budget ? seconds(options.budget) : undefined;
const givenJobs = options.jobs ? whole("jobs", 1) : undefined;

const toWholeCycles = (rounds: number) => Math.ceil(rounds / CYCLE.length) * CYCLE.length;
const minRounds = toWholeCycles(whole("min-rounds", 0));
const maxRounds = toWholeCycles(whole("max-rounds", 1));
if (maxRounds < minRounds) throw new Error(`--max-rounds ${options["max-rounds"]} is fewer than --min-rounds ${options["min-rounds"]}`);

const changed = changedFiles(repoRoot, base, headRef);
const suites = options.suites?.split(",");
const subjectPattern = options.subjects ? new RegExp(options.subjects) : undefined;
const isCandidate = ({ id, suite }: Subject) => (!suites || suites.includes(suite)) && (!subjectPattern || subjectPattern.test(id));

const wanted = options.runtimes?.split(",");
const unknownRuntime = wanted?.find((runtime) => !RUNTIMES.includes(runtime as RuntimeName));
if (unknownRuntime !== undefined) throw new Error(`--runtimes "${unknownRuntime}" isn't one of ${RUNTIMES.join(", ")}`);
const isWanted = (runtime: RuntimeName) => !wanted || wanted.includes(runtime);
const allowedRuntimes = RUNTIMES.filter(isWanted);
const simulateNode = isWanted("node") && !options["wall-clock"];

const narrowed = suites || subjectPattern ? " allowed by `--suites` and `--subjects`" : "";
const noSubjectSelected = options.all
  ? "No subject matches `--suites` and `--subjects`, so nothing was measured."
  : `No subject${narrowed} uses a file under \`src/\` changed since the base, so nothing was measured. \`--all\` measures every subject.`;
const onlyNeedsNode =
  "This change only needs Node, which `--runtimes` leaves out, so nothing was measured. `--all` measures every subject on every installed runtime.";
let notInstalled = allowedRuntimes.some(isInstalled) ? [] : allowedRuntimes;
let nothingMeasured =
  !options.all && measuredChanges(changed).length === 0
    ? noSubjectSelected
    : notInstalled.length > 0
      ? `${notInstalled.join(", ")} ${notInstalled.length === 1 ? "isn't" : "aren't"} installed, so nothing was measured.`
      : undefined;

console.error(`${changed.length} file(s) changed between ${baseRef} (${base.slice(0, 10)}) and ${headRef ?? "the working tree"}`);

function simulationJobs(): number {
  const cpus = dockerCpus();
  if (cpus === undefined) {
    throw new Error(
      "Measuring Node by simulation needs Docker running: see “Setting up simulation” in test/benchmarks/compare/README.md. Or pass --wall-clock to measure Node by wall clock instead."
    );
  }
  return givenJobs ?? cpus;
}

function subjectsOn(name: string, loaded: LoadedSubjects | Error): Map<string, Subject> {
  if (loaded instanceof Error) {
    console.error(`The subjects don't load against ${name}: ${loaded.message}`);
    return new Map();
  }
  return new Map(loaded.subjects.filter(isCandidate).map((subject) => [subject.id, subject]));
}

function warnOfSharedLoadFailures(baseLoaded: LoadedSubjects | Error, headLoaded: LoadedSubjects | Error): void {
  if (baseLoaded instanceof Error || headLoaded instanceof Error) return;
  for (const failure of headLoaded.failures) {
    if (baseLoaded.failures.some(({ module }) => module === failure.module)) {
      console.error(`${failure.module} doesn't load against either side, so its subjects are left out: ${failure.message}`);
    }
  }
}

interface Selected {
  subjectIds: string[];
  /** The runtimes the change needs, whether or not `--runtimes` allows them or they are installed. */
  needed: RuntimeName[];
  pairs: number;
  /** Harness modules that load against the head but not the base, which the base loads from its own tooling instead. */
  ownCopies: string[];
  /** Those of `ownCopies` that a selected subject of the base's comes from. */
  ownCopiesMeasured: string[];
}

/**
 * The subjects to measure, from what each built side has, the runtimes the
 * change needs, and how many of the subjects' scenarios both sides have, to
 * pair. A harness module that loads against the head but not the base is
 * measured on the base with the base's own copy of it.
 */
async function select(sides: Sides): Promise<Selected> {
  let [baseLoaded, headLoaded] = await Promise.all([loadSubjects(sides.a), loadSubjects(sides.b)]);
  const ownCopies = harnessesFailingOnBaseAlone(baseLoaded, headLoaded);
  if (ownCopies.length > 0) baseLoaded = await loadSubjects(sides.a, { ownCopies });
  if (baseLoaded instanceof Error && headLoaded instanceof Error) {
    throw new Error(`The subjects don't load against either side: ${headLoaded.message}`);
  }
  warnOfSharedLoadFailures(baseLoaded, headLoaded);
  const onBase = subjectsOn("the base", baseLoaded);
  const onHead = subjectsOn("the head", headLoaded);
  const closuresOn = async (subjects: Map<string, Subject>, sources: string) => {
    await using graph = await createSourceGraph(sources);
    return new Map(await Promise.all([...subjects].map(async ([id, { uses }]) => [id, await graph.closureOf(uses)] as const)));
  };
  const closures = options.all ? [] : await Promise.all([closuresOn(onBase, sides.sources.a), closuresOn(onHead, sides.sources.b)]);
  const subjectIds = options.all ? [...new Set([...onHead.keys(), ...onBase.keys()])] : selectSubjects(closures, changed);
  const needed: RuntimeName[] = options.all || runtimesFor(closures, changed) === "all" ? RUNTIMES : ["node"];
  const pairs = subjectIds.reduce((sum, id) => sum + (onBase.has(id) ? (onHead.get(id)?.scenarios.length ?? 0) : 0), 0);
  const ownCopiesMeasured = ownCopies.filter((module) => subjectIds.some((id) => onBase.get(id)?.uses.some((use) => use.module === module)));
  if (ownCopiesMeasured.length > 0) {
    console.error(`${ownCopiesMeasured.length} harness module(s) don't load against the base, so the base runs its own copy of them`);
  }
  return { subjectIds, needed, pairs, ownCopies, ownCopiesMeasured };
}

function announceRuntimes(wallClockRuntimes: RuntimeName[], notInstalled: RuntimeName[]): void {
  const measuredBy = [...(simulateNode ? ["node by simulation"] : []), ...(wallClockRuntimes.length > 0 ? [`${wallClockRuntimes.join(", ")} by wall clock`] : [])];
  console.error(`Measuring on ${measuredBy.join(" and ")}`);
  if (notInstalled.length > 0) {
    console.error(`${notInstalled.join(", ")} not installed, so not measured, though this change is measured on every runtime.`);
  }
}

function announceDuration(pairs: number, jobs: number, wallClockRuntimes: RuntimeName[], budget: number, secondsFor: (rounds: number) => number): void {
  const minutes = (duration: number) => Math.ceil(duration / SECONDS_PER_MINUTE);
  if (simulateNode) {
    console.error(
      `${pairs} pair(s) simulated on Node, ${pairs * SIMULATED_SIDES} process(es), ${jobs} at a time: about ${minutes((pairs * SIMULATED_SIDES * SIMULATED_SECONDS_PER_PROCESS) / jobs)} min, and more for any that change, which are simulated again with optimisation on.`
    );
  }
  if (wallClockRuntimes.length === 0) return;
  if (processes < 2) console.error(ONE_PROCESS_WARNING.replaceAll("**", ""));
  const scope = `${pairs} pair(s) on each of ${wallClockRuntimes.length} runtime(s) by wall clock, in ${processes} process(es) each`;
  if (budgetSeconds === undefined) {
    console.error(
      `${scope}: a budget of ${minutes(budget)} min, enough for every pair to run to ${maxRounds} rounds a process. Pairs whose verdict is clear stop sooner, so the run usually takes less. Narrow with --subjects or --suites, or set --budget.`
    );
  } else if (secondsFor(minRounds) > budget) {
    console.error(
      `${scope} need at least ${minutes(secondsFor(minRounds))} min for ${minRounds} rounds of each a process, beyond loading and checking, so with a ${budget} s budget some will be unmeasured. Raise --budget, or narrow with --subjects or --suites.`
    );
  }
}

let budget = budgetSeconds ?? 0;
let ownCopiesMeasured: string[] = [];
let simulation: SimulationResult | undefined;
let wallClock: WallClockResults = { results: [], failedProcesses: [] };
if (!nothingMeasured) {
  console.error("Building the base and the head…");
  const sides = buildSides({ repoRoot, base, head: headRef && head, outDir: path.join(buildRoot, "compare-sides") });
  try {
    const selected = await select(sides);
    const { subjectIds, needed, pairs, ownCopies } = selected;
    ownCopiesMeasured = selected.ownCopiesMeasured;
    console.error(`${subjectIds.length} subject(s) selected`);
    const asked = needed.filter(isWanted);
    notInstalled = asked.filter((runtime) => !isInstalled(runtime));
    const runtimes = asked.filter((runtime) => !notInstalled.includes(runtime));
    const wallClockRuntimes = simulateNode ? runtimes.filter((runtime) => runtime !== "node") : runtimes;
    const secondsFor = (rounds: number) => (pairs * wallClockRuntimes.length * processes * rounds * SIDE_COUNT * sliceMs) / MS_PER_SECOND;
    budget = budgetSeconds ?? Math.ceil(secondsFor(maxRounds));
    if (subjectIds.length === 0) nothingMeasured = noSubjectSelected;
    else if (asked.length === 0) nothingMeasured = onlyNeedsNode;
    else {
      const jobs = simulateNode ? simulationJobs() : 0;
      announceRuntimes(wallClockRuntimes, notInstalled);
      announceDuration(pairs, jobs, wallClockRuntimes, budget, secondsFor);
      if (simulateNode) {
        simulation = await simulateComparison({
          repoRoot,
          scratch: path.join(buildRoot, "compare-simulation"),
          jobs,
          sides,
          ownCopies,
          subjectIds,
          floor: simulationFloor,
          optimisedFloor
        });
      }
      if (wallClockRuntimes.length > 0) {
        wallClock = measureByWallClock({
          repoRoot,
          scratch: path.join(buildRoot, "compare-plans"),
          sides,
          ownCopies,
          subjectIds,
          runtimes: wallClockRuntimes,
          processes,
          budgetSeconds: budget,
          firstSeed,
          measure: { sliceNs: sliceMs * NS_PER_MS, minRounds, maxRounds, floor, earlyStop: !options["no-early-stop"] }
        });
      }
    }
  } finally {
    sides.remove();
  }
}

const comparison = analyse(wallClock.results, {
  base: { ref: baseRef, sha: base },
  head: { ref: headRef ?? "working tree", sha: head },
  floor,
  budgetSeconds: budget,
  processes,
  firstSeed,
  failedProcesses: wallClock.failedProcesses,
  notInstalled,
  ...(ownCopiesMeasured.length > 0 && { ownCopies: ownCopiesMeasured }),
  ...(nothingMeasured && { nothingMeasured })
}, simulation);
const summary = markdown(comparison);
mkdirSync(reportDirectory, { recursive: true });
const invokedFrom = process.env.INIT_CWD ?? process.cwd();
const outputPath = (given: string | undefined, fallback: string) => (given ? path.resolve(invokedFrom, given) : path.join(reportDirectory, fallback));
const outputs = {
  json: outputPath(options.json, "report.json"),
  markdown: outputPath(options.markdown, "report.md"),
  html: outputPath(options.html, "report.html")
};
for (const file of Object.values(outputs)) mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(outputs.json, JSON.stringify(comparison, null, 2));
writeFileSync(outputs.markdown, summary);
writeFileSync(outputs.html, html(comparison));
console.log(summary);
console.error(`Reports: ${Object.values(outputs).join(", ")}`);
