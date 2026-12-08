/**
 * One measuring process, run by `cli.ts` with a plan file: loads the base, a
 * second copy of the base and the head as separate module copies, checks
 * every scenario's output on each, and interleaves them. Without a wall-clock
 * plan, it only checks and counts, for simulation to measure.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { measure } from "mitata";
import { interleave, type Measure, type Pair, type Round } from "./scheduler.ts";
import { currentRuntime, heapProbe, machine, runtimeVersion, seededRandom } from "./runtime.ts";
import { pairKey, type MeasuredPair, type Side, type Unpaired, type WorkerPlan, type WorkerResult } from "./protocol.ts";
import { loadSubjects } from "./sides.ts";
import { loadFailureOf, loadOf } from "./subjects/index.ts";
import type { LoadedSubjects, Scenario, Subject } from "./subjects/types.ts";

const SIDES: Side[] = ["a", "aPrime", "b"];
const SIDE_NAMES: Record<Side, string> = { a: "the base", aPrime: "the base's second copy", b: "the head" };
const MIN_SAMPLES = 4;
const BATCH_THRESHOLD_NS = 65_536;
const BATCH_UNROLL = 4;
const NS_PER_MS = 1e6;
const ALLOCATION_WARMUP_RUNS = 5;
const ALLOCATION_SAMPLES = 41;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function batchSamplesFittingSlice(sliceNs: number): number {
  return Math.max(BATCH_UNROLL, Math.floor(sliceNs / (MIN_SAMPLES * BATCH_THRESHOLD_NS * BATCH_UNROLL)) * BATCH_UNROLL);
}

const sliceOf =
  (scenario: Scenario): Measure =>
  async (sliceNs) =>
    (
      await measure(scenario.run as () => unknown, {
        min_cpu_time: sliceNs,
        min_samples: MIN_SAMPLES,
        batch_threshold: BATCH_THRESHOLD_NS,
        batch_unroll: BATCH_UNROLL,
        batch_samples: batchSamplesFittingSlice(sliceNs),
        gc: false
      })
    ).p50;

async function allocationOf(scenario: Scenario, heap: () => number): Promise<number> {
  for (let run = 0; run < ALLOCATION_WARMUP_RUNS; run++) await scenario.run();
  const samples: number[] = [];
  for (let sample = 0; sample < ALLOCATION_SAMPLES; sample++) {
    const before = heap();
    await scenario.run();
    samples.push(heap() - before);
  }
  return samples.sort((x, y) => x - y)[ALLOCATION_SAMPLES >> 1];
}

const plan: WorkerPlan = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { ownTooling } = plan.sides;
const optionsFor = (side: Side) => (side === "b" || !ownTooling ? {} : { ownTooling: ownTooling[side], ownCopies: ownTooling.modules });
const loaded = Object.fromEntries(await Promise.all(SIDES.map(async (side) => [side, await loadSubjects(plan.sides[side], optionsFor(side))]))) as Record<
  Side,
  LoadedSubjects | Error
>;
const heap = plan.sampleAllocation ? await heapProbe() : undefined;
const hasTimeLeft = () => plan.deadline === undefined || Date.now() < plan.deadline;
const unpaired: Unpaired[] = [];
const candidates: { pair: Pair; measured: Omit<MeasuredPair, "rounds"> }[] = [];
const loads: WorkerResult["loads"] = {};

function absence(subject: string, side: Side, other: Subject | undefined): Unpaired {
  const subjects = loaded[side];
  if (subjects instanceof Error) return { subject, reason: "invalid", detail: `${SIDE_NAMES[side]} doesn't load: ${subjects.message}` };
  const failure = other && loadFailureOf(other, subjects.failures);
  return {
    subject,
    reason: failure ? "invalid" : side === "b" ? "removed" : "new",
    ...(failure && { detail: `${failure.module} doesn't load against ${SIDE_NAMES[side]}: ${failure.message}` })
  };
}

for (const subject of plan.subjectIds) {
  const onSide = Object.fromEntries(
    SIDES.map((side) => {
      const subjects = loaded[side];
      return [side, subjects instanceof Error ? undefined : subjects.subjects.find(({ id }) => id === subject)];
    })
  ) as Record<Side, Subject | undefined>;
  const missing = SIDES.find((side) => !onSide[side]);
  if (missing) {
    unpaired.push(absence(subject, missing, onSide[missing === "b" ? "a" : "b"]));
    continue;
  }
  const { a, aPrime, b } = onSide as Record<Side, Subject>;
  loads[subject] = loadOf(b);
  for (const scenario of b.scenarios) {
    const scenarios = {
      a: a.scenarios.find(({ name }) => name === scenario.name),
      aPrime: aPrime.scenarios.find(({ name }) => name === scenario.name),
      b: scenario
    };
    if (!scenarios.a || !scenarios.aPrime) {
      unpaired.push({ subject, scenario: scenario.name, reason: "new" });
      continue;
    }
    const checked: Partial<Record<Side, Awaited<ReturnType<Scenario["check"]>>>> = {};
    try {
      for (const side of SIDES) checked[side] = await scenarios[side]!.check();
    } catch (error) {
      const side = SIDES.find((candidate) => !checked[candidate])!;
      unpaired.push({ subject, scenario: scenario.name, reason: "invalid", detail: `on ${SIDE_NAMES[side]}: ${messageOf(error)}` });
      continue;
    }
    candidates.push({
      pair: {
        prior: plan.wallClock?.priorRounds[pairKey(subject, scenario.name)] ?? [],
        a: sliceOf(scenarios.a),
        aPrime: sliceOf(scenarios.aPrime),
        b: sliceOf(scenarios.b)
      },
      measured: {
        subject,
        scenario: scenario.name,
        shortStream: scenario.shortStream,
        counts: { a: checked.a!, b: checked.b! },
        ...(heap && hasTimeLeft() && { heap: { a: await allocationOf(scenarios.a, heap), b: await allocationOf(scenarios.b, heap) } })
      }
    });
  }
  for (const { name } of a.scenarios) {
    if (!b.scenarios.some((scenario) => scenario.name === name)) unpaired.push({ subject, scenario: name, reason: "removed" });
  }
}

const wallClock = plan.wallClock;
const rounds = wallClock
  ? await interleave(
      candidates.map(({ pair }) => pair),
      {
        budgetNs: plan.deadline === undefined ? Infinity : Math.max(0, plan.deadline - Date.now()) * NS_PER_MS,
        sliceNs: wallClock.sliceNs,
        minRounds: wallClock.minRounds,
        maxRounds: wallClock.maxRounds,
        floor: wallClock.floor,
        earlyStop: wallClock.earlyStop,
        now: () => performance.now() * 1e6,
        random: seededRandom(wallClock.seed)
      }
    )
  : candidates.map((): Round[] => []);

const result: WorkerResult = {
  runtime: currentRuntime(),
  version: runtimeVersion(),
  machine: machine(),
  pairs: candidates.map(({ measured }, index) => ({ ...measured, rounds: rounds[index] })),
  unpaired,
  loads
};
writeFileSync(plan.output, JSON.stringify(result));
