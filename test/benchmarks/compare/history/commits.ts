import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { ERAS, type EraName } from "../subjects/eras.ts";
import { withPr, type Commit } from "./point.ts";

const INTEGRITY_SCRIPT = ".github/scripts/published-package-integrity.sh";
const FIELD = "\u001f";
const GREP_NO_MATCH = 1;

const git = (repoRoot: string, ...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();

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

export function commitOf(repoRoot: string, sha: string): Commit {
  const [full, parent = "", date, subject] = git(repoRoot, "show", "-s", `--format=%H${FIELD}%P${FIELD}%cI${FIELD}%s`, sha).split(FIELD);
  const version = JSON.parse(git(repoRoot, "show", `${full}:package.json`)).version as string;
  const position = Number(git(repoRoot, "rev-list", "--first-parent", "--count", full));
  return withPr({ sha: full, parent: parent.split(" ")[0], position, date, subject, version, era: eraOfCommit(repoRoot, full) });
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
    .map((tag) => ({ tag, position: Number(git(repoRoot, "rev-list", "--first-parent", "--count", tag)) }));
}

/** `commits` dealt round-robin into at most `count` shards, so each shard spans the history. */
export function shardsOf(commits: string[], count: number): string[][] {
  const shards = Array.from({ length: Math.min(count, commits.length) }, () => [] as string[]);
  commits.forEach((sha, index) => shards[index % shards.length].push(sha));
  return shards;
}
