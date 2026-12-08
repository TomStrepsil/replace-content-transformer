import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ERAS, type EraName } from "../subjects/eras.ts";
import type { Commit, Failure } from "./point.ts";

const INTEGRITY_SCRIPT = ".github/scripts/published-package-integrity.sh";
const FIELD = "\u001f";
const GREP_NO_MATCH = 1;

const git = (repoRoot: string, ...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
const positionOf = (repoRoot: string, revision: string) => Number(git(repoRoot, "rev-list", "--first-parent", "--count", revision));

/** Every first-parent commit of `ref`, oldest first. */
export function firstParentCommits(repoRoot: string, ref: string): string[] {
  return git(repoRoot, "rev-list", "--first-parent", "--reverse", ref).split("\n").filter(Boolean);
}

/** The full SHA of the commit `revision` names. */
export const fullSha = (repoRoot: string, revision: string) => git(repoRoot, "rev-parse", "--verify", `${revision}^{commit}`);

function hasWord(repoRoot: string, sha: string, word: string): boolean {
  const { status, stderr } = spawnSync("git", ["grep", "--quiet", "--word-regexp", word, sha, "--", "src"], { cwd: repoRoot, encoding: "utf8" });
  if (status === 0) return true;
  if (status === GREP_NO_MATCH) return false;
  throw new Error(`git grep at ${sha} failed: ${stderr.trim()}`);
}

/** The API era a commit's source belongs to, by the engine or processor it declares, as the public-API drivers decide it. */
export function eraOfCommit(repoRoot: string, sha: string): EraName {
  const era = ERAS.find(({ engine }) => hasWord(repoRoot, sha, engine));
  if (!era) throw new Error(`${sha} declares none of ${ERAS.map(({ engine }) => engine).join(", ")}, so its API era is unknown`);
  return era.name;
}

/** Finds the PR that merged a commit, or gives undefined for one no PR merged. */
export type FindPr = (sha: string) => Promise<number | undefined>;

/** A commit as git describes it, without the PR that merged it, which `FindPr` looks up. */
export function commitOf(repoRoot: string, sha: string): Commit {
  const [full, parent = "", date, subject] = git(repoRoot, "show", "-s", `--format=%H${FIELD}%P${FIELD}%cI${FIELD}%s`, sha).split(FIELD);
  const version = JSON.parse(git(repoRoot, "show", `${full}:package.json`)).version as string;
  return { sha: full, parent: parent.split(" ")[0], position: positionOf(repoRoot, full), date, subject, version, era: eraOfCommit(repoRoot, full) };
}

/** A commit whose simulation failed, placed in the history by git alone, since its failure may have been in reading the rest. */
export function failureOf(repoRoot: string, sha: string, error: string, pr: number | undefined): Failure {
  return { sha, position: positionOf(repoRoot, sha), subject: git(repoRoot, "show", "-s", "--format=%s", sha), error, ...(pr && { pr }) };
}

export interface PullRequest {
  number: number;
  merged_at: string | null;
  merge_commit_sha: string | null;
}

/** Of the PRs GitHub associates with a commit, the one that merged it: a PR that only contains the commit didn't. */
export const mergingPr = (sha: string, pulls: PullRequest[]) => pulls.find((pull) => pull.merged_at !== null && pull.merge_commit_sha === sha)?.number;

const GITHUB_API = "https://api.github.com";
const LOOKUP_ATTEMPTS = 3;
const LOOKUP_RETRY_DELAY_MS = 2000;
const SERVER_ERROR = 500;

/** Fetches `url`, trying again after a network error or a server error, which are usually brief. */
async function fetchRetrying(url: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, init);
      if (response.status < SERVER_ERROR || attempt === LOOKUP_ATTEMPTS) return response;
    } catch (error) {
      if (attempt === LOOKUP_ATTEMPTS) throw error;
    }
    await delay(LOOKUP_RETRY_DELAY_MS * attempt);
  }
}

/** Looks up, on GitHub, the PR that merged each commit of `repository` (`owner/name`), with `token` if given, as unauthenticated requests are rate limited. */
export function prFinder(repository: string, token?: string): FindPr {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "performance-history",
    ...(token && { Authorization: `Bearer ${token}` })
  };
  return async (sha) => {
    const response = await fetchRetrying(`${GITHUB_API}/repos/${repository}/commits/${sha}/pulls`, { headers });
    if (!response.ok) throw new Error(`looking up the PR that merged ${sha} failed: ${response.status} ${await response.text()}`);
    return mergingPr(sha, (await response.json()) as PullRequest[]);
  };
}

function integrityOf(repoRoot: string, sha: string): string {
  return execFileSync(path.join(repoRoot, INTEGRITY_SCRIPT), [sha], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

/** Whether the package `sha` would publish differs from its parent's, ignoring the version. A root commit always does. */
export function changesThePackage(repoRoot: string, commit: Commit): boolean {
  return !commit.parent || integrityOf(repoRoot, commit.sha) !== integrityOf(repoRoot, commit.parent);
}

/** Each release tag merged into `ref`, newest first, with its place in the first-parent history. */
export function releasesOf(repoRoot: string, ref: string): { tag: string; position: number }[] {
  return git(repoRoot, "tag", "--merged", ref, "--list", "v*", "--sort=-v:refname")
    .split("\n")
    .filter(Boolean)
    .map((tag) => ({ tag, position: positionOf(repoRoot, tag) }));
}

/** `commits` dealt round-robin into at most `count` shards, so each shard spans the history. */
export function shardsOf(commits: string[], count: number): string[][] {
  const shards = Array.from({ length: Math.min(count, commits.length) }, () => [] as string[]);
  commits.forEach((sha, index) => shards[index % shards.length].push(sha));
  return shards;
}
