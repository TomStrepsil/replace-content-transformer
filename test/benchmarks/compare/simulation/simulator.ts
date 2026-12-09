import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WorkerPlan, WorkerResult } from "../protocol.ts";
import type { LoadOptions } from "../subjects/types.ts";
import { measuredCost, type SimulatedCost } from "./callgrind.ts";
import { MEASURED_RUN, type Optimisation } from "./runs.ts";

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

export interface Simulator {
  /** Node's version in the image. */
  version: string;
  valgrind: string;
  /** The hash of the files the image is built from, which pin everything in it that a cost depends on. */
  context: string;
  jobs: number;
  /** Runs the measuring worker without measuring, natively in the image, to pair, check and count the scenarios of each side. */
  check(plan: WorkerPlan): WorkerResult;
  /** Each task's cost, or why it couldn't be measured, in the order given. */
  measure(tasks: SimulationTask[], optimisation: Optimisation): Promise<(SimulatedCost | Error)[]>;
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

async function inPool<T, R>(items: T[], limit: number, each: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await each(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return results;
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
  const simulationWorker = fileURLToPath(new URL("./worker.js", import.meta.url));
  mkdirSync(scratch, { recursive: true });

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
      async measure(tasks, optimisation) {
        let done = 0;
        const step = Math.max(1, Math.ceil(tasks.length / PROGRESS_STEPS));
        return inPool(tasks.map((task, index) => ({ task, index })), jobs, async ({ task, index }) => {
          const out = path.join(scratch, `${optimisation}-${index}.out`);
          const { status, output } = await docker([
            "exec",
            container,
            "simulate",
            out,
            optimisation,
            simulationWorker,
            task.side,
            task.subject,
            task.scenario,
            JSON.stringify(task.load)
          ]);
          if (++done % step === 0 || done === tasks.length) console.error(`  ${done} of ${tasks.length} simulated`);
          try {
            if (status !== 0) {
              const log = existsSync(`${out}.log`) ? readFileSync(`${out}.log`, "utf8") : "";
              return new Error(`exited with status ${status}: ${tail(`${output}\n${log}`)}`);
            }
            return measuredCost(readFileSync(out, "utf8"), MEASURED_RUN);
          } catch (error) {
            return error instanceof Error ? error : new Error(String(error));
          } finally {
            rmSync(out, { force: true });
            rmSync(`${out}.log`, { force: true });
          }
        });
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
