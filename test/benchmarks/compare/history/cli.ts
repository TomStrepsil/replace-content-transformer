/**
 * `npm run bench:history -w test/benchmarks -- plan --pages <gh-pages checkout> [--rebuild] [--retry-failed] [--shards <n>] [--ref <ref>]`
 * `npm run bench:history -w test/benchmarks -- measure --out <directory> [--jobs <n>] <sha>...`
 * `npm run bench:history -w test/benchmarks -- page --pages <gh-pages checkout> [--ref <ref>]`
 *
 * Plans, measures and publishes the performance history. See `README.md` here.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { subjects as headSubjects } from "../subjects/index.ts";
import { buildImage, contextHash, dockerCpus } from "../simulation/simulator.ts";
import { harnessHash } from "./harness.ts";
import { changesThePackage, commitOf, failureOf, firstParentCommits, fullSha, prFinder, releasesOf, shardsOf } from "./commits.ts";
import { pageOf } from "./page.ts";
import { POINT_SCHEMA_VERSION, type Failure, type Point } from "./point.ts";
import { simulateCommit } from "./simulate-commit.ts";

const SUITE = "api";
const HISTORY = "history";
const POINT = ".json";
const UNCHANGED_MARKER = ".package-unchanged.json";
const FAILED_MARKER = ".measure-failed.json";
const MARKERS = [UNCHANGED_MARKER, FAILED_MARKER];
const RECORDS = [POINT, ...MARKERS];

const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
const invokedFrom = process.env.INIT_CWD ?? process.cwd();
const [command, ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest,
  allowPositionals: true,
  options: {
    pages: { type: "string" },
    rebuild: { type: "boolean", default: false },
    "retry-failed": { type: "boolean", default: false },
    shards: { type: "string", default: "8" },
    ref: { type: "string", default: "origin/main" },
    out: { type: "string" },
    jobs: { type: "string" }
  }
});
const fromInvocation = (file: string) => path.resolve(invokedFrom, file);

function requireOption(name: "pages" | "out"): string {
  const value = values[name];
  if (!value) throw new Error(`${command} needs --${name}`);
  return value;
}

/** The package's repository on the web, from its `package.json`, for the page's links to commits and PRs. */
function repositoryUrl(): string {
  const { repository } = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  return (typeof repository === "string" ? repository : repository.url).replace(/^git\+/, "").replace(/\.git$/, "");
}

/** Finds the PR that merged each commit in the package's own repository on GitHub. */
const findPr = prFinder(new URL(repositoryUrl()).pathname.slice(1), process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN);

function pointsIn(history: string): Point[] {
  if (!existsSync(history)) return [];
  return readdirSync(history)
    .filter((file) => file.endsWith(POINT) && !MARKERS.some((marker) => file.endsWith(marker)))
    .map((file) => JSON.parse(readFileSync(path.join(history, file), "utf8")) as Point);
}

/** Each commit whose simulation failed, as its marker records it. */
function failuresIn(history: string): Failure[] {
  if (!existsSync(history)) return [];
  return readdirSync(history)
    .filter((file) => file.endsWith(FAILED_MARKER))
    .map((file) => JSON.parse(readFileSync(path.join(history, file), "utf8")) as Failure);
}

function recorded(history: string, sha: string): boolean {
  const kept = values["retry-failed"] ? RECORDS.filter((suffix) => suffix !== FAILED_MARKER) : RECORDS;
  return kept.some((suffix) => existsSync(path.join(history, `${sha}${suffix}`)));
}

/** Writes a commit's record, replacing any other it had, so a commit has one. */
function record(history: string, sha: string, suffix: string, content: unknown): void {
  for (const other of RECORDS) rmSync(path.join(history, `${sha}${other}`), { force: true });
  writeFileSync(path.join(history, `${sha}${suffix}`), JSON.stringify(content, null, 2));
}

async function plan(): Promise<void> {
  const history = path.join(fromInvocation(requireOption("pages")), HISTORY);
  const context = contextHash(repoRoot);
  const harness = await harnessHash(repoRoot);
  const stale = pointsIn(history).some((point) => point.image.context !== context || point.harness !== harness);
  const rebuild = values.rebuild || stale;
  const commits = firstParentCommits(repoRoot, values.ref).filter((sha) => rebuild || !recorded(history, sha));
  const include = shardsOf(commits, Number(values.shards)).map((shard, index) => ({ shard: index, commits: shard.join(" ") }));
  console.log(JSON.stringify({ rebuild, include }));
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Records each commit as a point or a marker. A commit that fails is recorded as failed, so only a crash stops the run.
 * The image is built before any commit, so a failure to build it is a crash, not a failure of each commit.
 * A commit whose PR can't be looked up gets no record, so the next run tries it again, and the run exits non-zero, so a rebuild without it isn't published.
 */
async function measure(revisions: string[], out: string): Promise<void> {
  const history = path.join(out, HISTORY);
  mkdirSync(history, { recursive: true });
  const jobs = values.jobs ? Number(values.jobs) : (dockerCpus() ?? 1);
  const harness = await harnessHash(repoRoot);
  buildImage(repoRoot);
  const subjectIds = (await headSubjects()).subjects.filter(({ suite }) => suite === SUITE).map(({ id }) => id);
  for (const sha of revisions.map((revision) => fullSha(repoRoot, revision))) {
    let pr: number | undefined;
    try {
      pr = await findPr(sha);
    } catch (error) {
      process.exitCode = 1;
      console.error(`${sha.slice(0, 10)}: not recorded, so tried again on the next run, as its PR couldn't be looked up: ${messageOf(error)}`);
      continue;
    }
    try {
      const commit = commitOf(repoRoot, sha);
      if (!changesThePackage(repoRoot, commit)) {
        record(history, sha, UNCHANGED_MARKER, { sha, parent: commit.parent });
        console.error(`${sha.slice(0, 10)}: the published package is unchanged, so no point`);
        continue;
      }
      console.error(`${sha.slice(0, 10)} (v${commit.version}, ${commit.era} API): simulating ${subjectIds.length} subject(s)`);
      const { image, machine, results, gaps } = await simulateCommit({ repoRoot, sha, subjectIds, jobs });
      for (const { subject, scenario, detail } of gaps.filter(({ reason }) => reason === "invalid")) {
        console.error(`${sha.slice(0, 10)}: no point for ${subject}${scenario ? `, ${scenario}` : ""}: ${detail ?? "its output was wrong"}`);
      }
      const point: Point = { schemaVersion: POINT_SCHEMA_VERSION, commit: { ...commit, ...(pr && { pr }) }, image, harness, machine, measuredAt: new Date().toISOString(), results, gaps };
      record(history, sha, POINT, point);
    } catch (error) {
      const message = messageOf(error);
      record(history, sha, FAILED_MARKER, failureOf(repoRoot, sha, message, pr));
      console.error(`${sha.slice(0, 10)}: failed, so marked and skipped until a rebuild or a retry of failed commits: ${message}`);
    }
  }
}

function page(): void {
  const pages = fromInvocation(requireOption("pages"));
  const history = path.join(pages, HISTORY);
  const html = pageOf(pointsIn(history), { failures: failuresIn(history), releases: releasesOf(repoRoot, values.ref), repository: repositoryUrl() });
  writeFileSync(path.join(pages, "index.html"), html);
}

switch (command) {
  case "plan":
    await plan();
    break;
  case "measure":
    await measure(positionals, fromInvocation(requireOption("out")));
    break;
  case "page":
    page();
    break;
  default:
    throw new Error(`${command ?? "no command"} isn't one of plan, measure or page`);
}
