import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { filesToMutate, unselectableFiles } from "./files-to-mutate.ts";

const DEFAULT_BASE = "origin/main";
const STRYKER_PACKAGE = "@stryker-mutator/core/package.json";

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8" });
}

function gitPaths(...args: string[]): string[] {
  return git(...args, "-z").split("\0").filter(Boolean);
}

function indented(files: string[]): string {
  return files.map((file) => `  ${file}`).join("\n");
}

const BASE_FLAG = "--base";

function splitBase(args: string[]): { base: string; strykerArgs: string[] } {
  const at = args.findIndex((arg) => arg === BASE_FLAG || arg.startsWith(`${BASE_FLAG}=`));
  if (at === -1) return { base: DEFAULT_BASE, strykerArgs: args };
  const [flag, inline] = args[at].split(/=(.*)/s);
  const base = inline ?? args[at + 1];
  if (!base || base.startsWith("-")) {
    console.error(`${flag} needs a git ref, such as ${BASE_FLAG} origin/main`);
    process.exit(1);
  }
  return { base, strykerArgs: args.toSpliced(at, inline === undefined ? 2 : 1) };
}

function mergeBaseWith(base: string): string {
  try {
    return git("merge-base", base, "HEAD").trim();
  } catch {
    console.error(`No common ancestor found with ${base}. Fetch it first, or pass ${BASE_FLAG} <ref> to compare with another.`);
    process.exit(1);
  }
}

function strykerBin(): string {
  const require = createRequire(import.meta.url);
  const packageJson = require.resolve(STRYKER_PACKAGE);
  const { bin } = require(STRYKER_PACKAGE) as { bin: { stryker: string } };
  return join(dirname(packageJson), bin.stryker);
}

const { base, strykerArgs } = splitBase(process.argv.slice(2));

const mergeBase = mergeBaseWith(base);
const changed = [
  ...gitPaths("diff", "--name-only", "--diff-filter=d", mergeBase),
  ...gitPaths("ls-files", "--others", "--exclude-standard")
];
const files = filesToMutate([...new Set(changed)]);

if (files.length === 0) {
  console.log(`No source files under src/ changed against ${base}.`);
  process.exit(0);
}

const unselectable = unselectableFiles(files);
if (unselectable.length > 0) {
  console.error(
    `Stryker's --mutate splits on commas and reads glob characters as patterns, so it can't select:\n${indented(unselectable)}\nRename them, or run npx stryker run --mutate <patterns> yourself.`
  );
  process.exit(1);
}

console.log(`Mutating ${files.length} file(s) changed against ${base}:\n${indented(files)}\n`);

const { status, error } = spawnSync(
  process.execPath,
  [strykerBin(), "run", "--incremental", "--mutate", files.join(","), ...strykerArgs],
  { stdio: "inherit" }
);
if (error) {
  console.error(`Could not start Stryker: ${error.message}`);
  process.exit(1);
}
process.exit(status ?? 1);
