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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildSides, loadSubjects, type Sides } from "./sides.ts";
import { analyse, html, markdown, ONE_PROCESS_WARNING, type FailedProcess } from "./report.ts";
import { changedFiles, createSourceGraph, measuredChanges, mergeBase, runtimesFor, selectSubjects } from "./select.ts";
import type { LoadedSubjects, Subject } from "./subjects/types.ts";
import { pairKey, type SimulationResult, type WorkerPlan, type WorkerResult } from "./protocol.ts";
import type { RuntimeName } from "./runtime.ts";
import { CYCLE, type Round } from "./scheduler.ts";
import { simulateComparison } from "./simulation/compare.ts";
import { dockerCpus } from "./simulation/simulator.ts";

const RUNTIMES: RuntimeName[] = ["node", "bun", "deno"];
const SECONDS_PER_UNIT: Record<string, number> = { s: 1, m: 60, h: 3600 };
const NS_PER_MS = 1e6;
const MS_PER_SECOND = 1e3;
const SIMULATED_SECONDS_PER_PROCESS = 8;
const SIMULATED_SIDES = 2;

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

function workerCommand(runtime: RuntimeName, worker: string, plan: string): [string, string[]] {
  switch (runtime) {
    case "node":
      return [process.execPath, [worker, plan]];
    case "bun":
      return ["bun", ["run", worker, plan]];
    case "deno":
      return ["deno", ["run", "--allow-read", "--allow-write", "--allow-env", "--allow-sys", worker, plan]];
  }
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

const SIDE_COUNT = 3;
const SECONDS_PER_MINUTE = 60;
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
if (unknownRuntime) throw new Error(`--runtimes ${unknownRuntime} isn't one of ${RUNTIMES.join(", ")}`);
const needed = options.all || runtimesFor(changed) === "all" ? RUNTIMES : (["node"] as RuntimeName[]);
const asked = needed.filter((runtime) => !wanted || wanted.includes(runtime));
const runtimes = asked.filter(isInstalled);

const simulateNode = runtimes.includes("node") && !options["wall-clock"];
const wallClockRuntimes = simulateNode ? runtimes.filter((runtime) => runtime !== "node") : runtimes;
const measuredBy = [...(simulateNode ? ["node by simulation"] : []), ...(wallClockRuntimes.length > 0 ? [`${wallClockRuntimes.join(", ")} by wall clock`] : [])];

const narrowed = suites || subjectPattern ? " allowed by `--suites` and `--subjects`" : "";
const noSubjectSelected = options.all
  ? "No subject matches `--suites` and `--subjects`, so nothing was measured."
  : `No subject${narrowed} uses a file under \`src/\` changed since the base, so nothing was measured. \`--all\` measures every subject.`;
let nothingMeasured =
  runtimes.length === 0
    ? asked.length === 0
      ? "This change only needs Node, which `--runtimes` leaves out, so nothing was measured. `--all` measures every subject on every installed runtime."
      : `${asked.join(", ")} ${asked.length === 1 ? "isn't" : "aren't"} installed, so nothing was measured.`
    : !options.all && measuredChanges(changed).length === 0
      ? noSubjectSelected
      : undefined;

console.error(
  `${changed.length} file(s) changed between ${baseRef} (${base.slice(0, 10)}) and ${headRef ?? "the working tree"}${nothingMeasured ? "" : `: measuring on ${measuredBy.join(" and ")}`}`
);

let jobs = 0;
if (!nothingMeasured && simulateNode) {
  const cpus = dockerCpus();
  if (cpus === undefined) {
    throw new Error(
      "Measuring Node by simulation needs Docker running: see “Setting up simulation” in test/benchmarks/compare/README.md. Or pass --wall-clock to measure Node by wall clock instead."
    );
  }
  jobs = options.jobs ? whole("jobs", 1) : cpus;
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

const results: WorkerResult[] = [];
const failedProcesses: FailedProcess[] = [];
let simulation: SimulationResult | undefined;
let pairsPerRuntime = 0;
const secondsPerRound = (SIDE_COUNT * sliceMs) / MS_PER_SECOND;
const secondsFor = (rounds: number) => pairsPerRuntime * wallClockRuntimes.length * processes * rounds * secondsPerRound;
const minutes = (duration: number) => Math.ceil(duration / SECONDS_PER_MINUTE);
let budget = budgetSeconds ?? 0;
if (!nothingMeasured) {
  console.error("Building the base and the head…");
  const sides = buildSides({
    repoRoot,
    base,
    head: headRef && head,
    outDir: path.join(buildRoot, "compare-sides")
  });
  try {
    const [baseLoaded, headLoaded] = await Promise.all([loadSubjects(sides.a), loadSubjects(sides.b)]);
    if (baseLoaded instanceof Error && headLoaded instanceof Error) {
      throw new Error(`The subjects don't load against either side: ${headLoaded.message}`);
    }
    warnOfSharedLoadFailures(baseLoaded, headLoaded);
    const onBase = subjectsOn("the base", baseLoaded);
    const onHead = subjectsOn("the head", headLoaded);
    let selected = [...new Set([...onHead.keys(), ...onBase.keys()])];
    if (!options.all) {
      const closuresOn = (subjects: Map<string, Subject>, sources: string) => {
        const graph = createSourceGraph(sources);
        return new Map([...subjects].map(([id, { uses }]) => [id, graph.closureOf(uses)]));
      };
      selected = selectSubjects([closuresOn(onBase, sides.sources.a), closuresOn(onHead, sides.sources.b)], changed);
    }
    pairsPerRuntime = selected.reduce((sum, id) => sum + (onBase.has(id) ? (onHead.get(id)?.scenarios.length ?? 0) : 0), 0);
    budget = budgetSeconds ?? Math.ceil(secondsFor(maxRounds));
    console.error(`${selected.length} subject(s) selected`);
    if (selected.length === 0) nothingMeasured = noSubjectSelected;
    else await measure(sides, selected);
  } finally {
    sides.remove();
  }
}

async function measure(sides: Sides, selected: string[]): Promise<void> {
  if (wallClockRuntimes.length > 0 && processes < 2) console.error(ONE_PROCESS_WARNING.replaceAll("**", ""));
  if (simulateNode) {
    console.error(
      `${pairsPerRuntime} pair(s) simulated on Node, ${pairsPerRuntime * SIMULATED_SIDES} process(es), ${jobs} at a time: about ${minutes((pairsPerRuntime * SIMULATED_SIDES * SIMULATED_SECONDS_PER_PROCESS) / jobs)} min, and more for any that change, which are simulated again with optimisation on.`
    );
  }
  if (wallClockRuntimes.length > 0) {
    const scope = `${pairsPerRuntime} pair(s) on each of ${wallClockRuntimes.length} runtime(s) by wall clock, in ${processes} process(es) each`;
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

  const worker = fileURLToPath(new URL("./worker.js", import.meta.url));
  const scratch = path.join(buildRoot, "compare-plans");
  mkdirSync(scratch, { recursive: true });
  const priorRounds = new Map<RuntimeName, Record<string, Round[][]>>(wallClockRuntimes.map((runtime) => [runtime, {}]));
  const allocationSampled = new Set<RuntimeName>();
  const totalProcesses = processes * wallClockRuntimes.length;
  let started = 0;
  try {
    if (simulateNode) {
      simulation = await simulateComparison({
        repoRoot,
        scratch: path.join(buildRoot, "compare-simulation"),
        jobs,
        sides,
        subjectIds: selected,
        floor: simulationFloor,
        optimisedFloor
      });
    }
    const deadline = Date.now() + budget * MS_PER_SECOND;
    for (let process_ = 0; process_ < processes; process_++) {
      for (const runtime of wallClockRuntimes) {
        const seed = firstSeed + started;
        const planFile = path.join(scratch, `${runtime}-${process_}.json`);
        const plan: WorkerPlan = {
          sides,
          subjectIds: selected,
          measure: true,
          priorRounds: priorRounds.get(runtime)!,
          deadline: Date.now() + Math.max(0, deadline - Date.now()) / (totalProcesses - started),
          sampleAllocation: !allocationSampled.has(runtime),
          sliceNs: sliceMs * NS_PER_MS,
          minRounds,
          maxRounds,
          floor,
          earlyStop: !options["no-early-stop"],
          seed,
          output: planFile.replace(/\.json$/, ".result.json")
        };
        writeFileSync(planFile, JSON.stringify(plan));
        console.error(`Measuring on ${runtime}, process ${process_ + 1} of ${processes} (seed ${seed})…`);
        const [command, args] = workerCommand(runtime, worker, planFile);
        started++;
        const { status, signal, error } = spawnSync(command, args, {
          stdio: ["ignore", "inherit", "inherit"],
          cwd: path.join(repoRoot, "test/benchmarks")
        });
        if (status !== 0) {
          const detail = error ? error.message : signal ? `killed by ${signal}` : `exited with status ${status}`;
          failedProcesses.push({ runtime, process: process_ + 1, detail });
          console.error(`The ${runtime} worker ${detail}: carrying on without its rounds`);
          continue;
        }
        const result: WorkerResult = JSON.parse(readFileSync(plan.output, "utf8"));
        results.push(result);
        allocationSampled.add(runtime);
        for (const { subject, scenario, rounds } of result.pairs) {
          const key = pairKey(subject, scenario);
          plan.priorRounds[key] = [...(plan.priorRounds[key] ?? []), rounds];
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const comparison = analyse(results, {
  base: { ref: baseRef, sha: base },
  head: { ref: headRef ?? "working tree", sha: head },
  floor,
  budgetSeconds: budget,
  processes,
  failedProcesses,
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
