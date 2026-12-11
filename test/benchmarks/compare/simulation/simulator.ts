import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkerPlan, WorkerResult } from "../protocol.ts";
import type { LoadOptions } from "../subjects/types.ts";
import { measuredCost, partCosts, type SimulatedCost } from "./callgrind.ts";
import { MEASURED_RUN } from "./runs.ts";
import { readingsFrom, type Reading, type Schedule } from "./steady-state.ts";

const IMAGE = "bench-compare-simulation";
const IMAGE_DIRECTORY = "test/benchmarks/compare/simulation";
const IMAGE_CONTEXT_FILES = ["Dockerfile", "simulate.sh"];
const CONTEXT_LABEL = "bench-compare.context";
const STDERR = 2;
const OUTPUT_TAIL_LINES = 12;
const PROGRESS_STEPS = 10;

/** One side of one scenario, to be measured in its own process, loading only what `load` names. */
export interface SimulationTask {
  side: string;
  subject: string;
  scenario: string;
  load: Omit<LoadOptions, "ownTooling">;
}

/** One side of one scenario, to be simulated with optimisation on for as long as `plan` says. */
export interface SteadyStateTask extends SimulationTask {
  schedule: Schedule;
}

export interface Simulator {
  /** Node's version in the image. */
  version: string;
  valgrind: string;
  /** The hash of the files the image is built from, which pin everything in it that a cost depends on. */
  context: string;
  jobs: number;
  /** Runs the measuring worker without measuring, natively in the image, to pair, check and count the scenarios of each side. */
  check(plan: WorkerPlan): WorkerResult;
  /** Each task's cost with optimisation off, or why it couldn't be measured, in the order given. */
  measure(tasks: SimulationTask[]): Promise<(SimulatedCost | Error)[]>;
  /** The task's readings with optimisation on, or why it couldn't be measured, sharing the jobs with every other task. */
  measureSteadyState(task: SteadyStateTask): Promise<Reading[] | Error>;
  stop(): void;
}

/** The CPUs Docker can use, or undefined when Docker isn't installed or running. */
export function dockerCpus(): number | undefined {
  const { status, stdout } = spawnSync("docker", ["info", "--format", "{{.NCPU}}"], { encoding: "utf8" });
  return status === 0 ? Number(stdout.trim()) : undefined;
}

const tail = (text: string) => text.trim().split("\n").slice(-OUTPUT_TAIL_LINES).join("\n");

function docker(args: string[]): Promise<{ status: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stderr.on("data", (data) => (output += data));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

/** Runs at most `limit` of the work given to it at once, starting the rest in the order given as each finishes. */
function limiter(limit: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <R>(work: () => Promise<R>): Promise<R> => {
    if (running < limit) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** The hash of the files the simulation image is built from: two images with the same hash give the same costs. */
export function contextHash(repoRoot: string): string {
  const hash = createHash("sha256");
  for (const file of IMAGE_CONTEXT_FILES) hash.update(readFileSync(path.join(repoRoot, IMAGE_DIRECTORY, file)));
  return hash.digest("hex");
}

function builtFrom(): string | undefined {
  const { status, stdout } = spawnSync("docker", ["image", "inspect", "--format", `{{ index .Config.Labels "${CONTEXT_LABEL}" }}`, IMAGE], {
    encoding: "utf8"
  });
  return status === 0 ? stdout.trim() : undefined;
}

/** Builds the image unless one built from the same Dockerfile and script is already loaded, such as one CI restored from its cache, and gives its context hash. */
export function buildImage(repoRoot: string): string {
  const context = contextHash(repoRoot);
  if (builtFrom() === context) return context;
  console.error("Building the simulation image, which takes a few minutes the first time…");
  execFileSync("docker", ["build", "--quiet", "--label", `${CONTEXT_LABEL}=${context}`, "--tag", IMAGE, path.join(repoRoot, IMAGE_DIRECTORY)], {
    stdio: ["ignore", "ignore", STDERR]
  });
  return context;
}

/**
 * The checkout, and its `node_modules` too where that resolves outside it,
 * such as a link to another worktree's install, each to be mounted at the
 * same path.
 */
function mounts(repoRoot: string): string[] {
  const dependencies = realpathSync(path.join(repoRoot, "node_modules"));
  const outside = path.relative(realpathSync(repoRoot), dependencies).startsWith("..");
  return [repoRoot, ...(outside ? [dependencies] : [])].flatMap((directory) => ["--volume", `${directory}:${directory}`]);
}

/** Builds the image if needed, and starts a container with the checkout mounted at the same path, for each process to run in. */
export function startSimulator({ repoRoot, scratch, jobs }: { repoRoot: string; scratch: string; jobs: number }): Simulator {
  const context = buildImage(repoRoot);
  const { uid, gid } = os.userInfo();
  const container = execFileSync(
    "docker",
    [
      "run",
      "--detach",
      "--rm",
      "--init",
      "--security-opt",
      "seccomp=unconfined",
      "--user",
      `${uid}:${gid}`,
      ...mounts(repoRoot),
      "--workdir",
      path.join(repoRoot, "test/benchmarks"),
      IMAGE,
      "sleep",
      "infinity"
    ],
    { encoding: "utf8" }
  ).trim();
  const execIn = (args: string[]) => execFileSync("docker", ["exec", container, ...args], { encoding: "utf8" }).trim();
  const checkWorker = fileURLToPath(new URL("../worker.js", import.meta.url));
  const workers = {
    unoptimised: fileURLToPath(new URL("./worker.js", import.meta.url)),
    optimised: fileURLToPath(new URL("./steady-state-worker.js", import.meta.url))
  };
  const inJobs = limiter(jobs);
  let processes = 0;
  const nextOut = () => path.join(scratch, `simulation-${processes++}.out`);
  mkdirSync(scratch, { recursive: true });

  function simulate<R>(
    { mode, task, out, plan = [] }: { mode: keyof typeof workers; task: SimulationTask; out: string; plan?: string[] },
    resultOf: () => R
  ): Promise<R | Error> {
    return inJobs(async () => {
      const worker = [workers[mode], task.side, task.subject, task.scenario, JSON.stringify(task.load), ...plan];
      const { status, output } = await docker(["exec", container, "simulate", out, mode, ...worker]);
      try {
        const log = existsSync(`${out}.log`) ? readFileSync(`${out}.log`, "utf8").trim() : "";
        if (status !== 0) return new Error(`exited with status ${status}: ${tail(`${output}\n${log}`)}`);
        if (log) return new Error(`valgrind reported: ${tail(log)}`);
        return resultOf();
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      } finally {
        for (const file of [out, `${out}.log`]) rmSync(file, { force: true });
      }
    });
  }

  try {
    return {
      version: execIn(["node", "--version"]).replace(/^v/, ""),
      valgrind: execIn(["printenv", "VALGRIND_CODSPEED_VERSION"]),
      context,
      jobs,
      check(plan) {
        const planFile = path.join(scratch, "check.json");
        writeFileSync(planFile, JSON.stringify(plan));
        execFileSync("docker", ["exec", container, "node", checkWorker, planFile], { stdio: ["ignore", STDERR, STDERR] });
        return JSON.parse(readFileSync(plan.output, "utf8"));
      },
      measure(tasks) {
        let done = 0;
        const step = Math.max(1, Math.ceil(tasks.length / PROGRESS_STEPS));
        return Promise.all(
          tasks.map(async (task) => {
            const out = nextOut();
            const cost = await simulate({ mode: "unoptimised", task, out }, () => measuredCost(readFileSync(out, "utf8"), MEASURED_RUN));
            if (++done % step === 0 || done === tasks.length) console.error(`  ${done} of ${tasks.length} simulated`);
            return cost;
          })
        );
      },
      measureSteadyState({ schedule, ...task }) {
        const out = nextOut();
        return simulate({ mode: "optimised", task, out, plan: [JSON.stringify(schedule)] }, () =>
          readingsFrom(partCosts(readFileSync(out, "utf8"), MEASURED_RUN), schedule)
        );
      },
      stop() {
        spawnSync("docker", ["rm", "--force", container], { stdio: "ignore" });
        rmSync(scratch, { recursive: true, force: true });
      }
    };
  } catch (error) {
    spawnSync("docker", ["rm", "--force", container], { stdio: "ignore" });
    throw error;
  }
}
