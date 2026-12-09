import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pairKey, type FailedProcess, type WallClockPlan, type WorkerPlan, type WorkerResult } from "./protocol.ts";
import type { RuntimeName } from "./runtime.ts";
import type { Round } from "./scheduler.ts";
import type { Sides } from "./sides.ts";

const MS_PER_SECOND = 1e3;

export interface WallClockOptions {
  repoRoot: string;
  /** Where plans and results go while running. */
  scratch: string;
  sides: Sides;
  /** Harness modules that don't load against the base, which A and A′ load from the base's own tooling instead. */
  ownCopies: string[];
  subjectIds: string[];
  runtimes: RuntimeName[];
  processes: number;
  budgetSeconds: number;
  /** The first process's seed. Each later process adds one. */
  firstSeed: number;
  measure: Omit<WallClockPlan, "priorRounds" | "seed">;
}

export interface WallClockResults {
  results: WorkerResult[];
  failedProcesses: FailedProcess[];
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

/**
 * Runs `processes` worker processes per runtime, one after another, each
 * runtime's in turn. Each gets an equal share of the budget left when it
 * starts, and the rounds every earlier process on its runtime measured, so a
 * pair stops on all of them. A process that fails is listed, and the rest
 * carry on without its rounds.
 */
export function measureByWallClock(options: WallClockOptions): WallClockResults {
  const { repoRoot, scratch, sides, ownCopies, subjectIds, runtimes, processes, firstSeed } = options;
  const worker = fileURLToPath(new URL("./worker.js", import.meta.url));
  const priorRounds = new Map(runtimes.map((runtime) => [runtime, {} as Record<string, Round[][]>]));
  const allocationSampled = new Set<RuntimeName>();
  const totalProcesses = processes * runtimes.length;
  const deadline = Date.now() + options.budgetSeconds * MS_PER_SECOND;
  const results: WorkerResult[] = [];
  const failedProcesses: FailedProcess[] = [];
  let started = 0;
  mkdirSync(scratch, { recursive: true });
  try {
    for (let process_ = 1; process_ <= processes; process_++) {
      for (const runtime of runtimes) {
        const seed = firstSeed + started;
        const planFile = path.join(scratch, `${runtime}-${process_}.json`);
        const plan: WorkerPlan = {
          sides,
          ownCopies,
          subjectIds,
          sampleAllocation: !allocationSampled.has(runtime),
          deadline: Date.now() + Math.max(0, deadline - Date.now()) / (totalProcesses - started),
          wallClock: { ...options.measure, priorRounds: priorRounds.get(runtime)!, seed },
          output: planFile.replace(/\.json$/, ".result.json")
        };
        writeFileSync(planFile, JSON.stringify(plan));
        console.error(`Measuring on ${runtime}, process ${process_} of ${processes} (seed ${seed})…`);
        started++;
        const [command, args] = workerCommand(runtime, worker, planFile);
        const { status, signal, error } = spawnSync(command, args, { stdio: ["ignore", "inherit", "inherit"], cwd: path.join(repoRoot, "test/benchmarks") });
        if (status !== 0) {
          const detail = error ? error.message : signal ? `killed by ${signal}` : `exited with status ${status}`;
          failedProcesses.push({ runtime, process: process_, detail });
          console.error(`The ${runtime} worker ${detail}: carrying on without its rounds`);
          continue;
        }
        const result: WorkerResult = JSON.parse(readFileSync(plan.output, "utf8"));
        results.push(result);
        allocationSampled.add(runtime);
        const prior = priorRounds.get(runtime)!;
        for (const { subject, scenario, rounds } of result.pairs) {
          const key = pairKey(subject, scenario);
          prior[key] = [...(prior[key] ?? []), rounds];
        }
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { results, failedProcesses };
}
