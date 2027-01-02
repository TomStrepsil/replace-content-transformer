import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { LoadedSubjects, LoadOptions } from "./subjects/types.ts";

/**
 * Built copies of the base (twice, as A and A′) and the head, each with this
 * checkout's harnesses and subjects, and its own copy of the package's
 * dependencies, so that no two sides share a module instance. A and A′ also
 * have the base's own tooling, as `own-test/`, to load a harness module from
 * that doesn't load against the base from this checkout's.
 */
export interface Sides {
  a: string;
  aPrime: string;
  b: string;
  /** The sources each side was built from, with a `tsconfig.json` covering them, for the import graph. */
  sources: { a: string; b: string };
  remove(): void;
}

export interface SideSources {
  repoRoot: string;
  /** The commit measured as A. */
  base: string;
  /** The commit measured as B, or the working tree when absent. */
  head?: string;
  /** Where the builds go: under the benchmark workspace, so that they resolve its dependencies. */
  outDir: string;
  /** Installs each commit side's own dependencies and peer dependencies, at the versions its lockfile resolved, instead of this checkout's. */
  ownDependencies?: boolean;
}

const TOOLING = "test";
const OWN_TOOLING = "own-test";
const SUBJECTS_MODULE = "test/benchmarks/compare/subjects/index.js";
const SKIPPED_TOOLING = new Set(["node_modules", "build", "results"]);
const GIT_BUFFER = 1 << 30;

function extract(repoRoot: string, archiveArguments: string[], into: string): void {
  mkdirSync(into, { recursive: true });
  const archive = execFileSync("git", ["archive", ...archiveArguments], { cwd: repoRoot, maxBuffer: GIT_BUFFER });
  execFileSync("tar", ["-x", "-C", into], { input: archive });
}

function extractSource(repoRoot: string, revision: string, into: string): void {
  extract(repoRoot, [revision, "src"], into);
}

/**
 * The revision's own tooling, beside the checkout's, at the same depth as
 * `test/`, so that its imports of `src/` reach the side's own build, which
 * every other subject on the side runs.
 */
function extractOwnTooling(repoRoot: string, revision: string, into: string): void {
  extract(repoRoot, [`--prefix=${OWN_TOOLING}/`, `${revision}:${TOOLING}`], into);
}

function copySource(repoRoot: string, into: string): void {
  cpSync(path.join(repoRoot, "src"), path.join(into, "src"), { recursive: true });
}

function copyTooling(repoRoot: string, into: string): void {
  const tooling = path.join(repoRoot, TOOLING);
  cpSync(tooling, path.join(into, TOOLING), {
    recursive: true,
    filter: (source) => !path.relative(tooling, source).split(path.sep).some((segment) => SKIPPED_TOOLING.has(segment))
  });
}

const RUNTIME_DEPENDENCY_FIELDS = ["dependencies"];
const ROOT_RUNTIME_DEPENDENCY_FIELDS = ["dependencies", "peerDependencies"];

function dependenciesOf(packageDirectory: string, fields: string[]): string[] {
  const manifest = JSON.parse(readFileSync(path.join(packageDirectory, "package.json"), "utf8"));
  return fields.flatMap((field) => Object.keys(manifest[field] ?? {}));
}

/** The package's runtime dependencies, peer dependencies included, and theirs, copied from this checkout's install into `into`. */
export function copyDependencies(repoRoot: string, into: string): void {
  const copied = new Set<string>();
  const copy = (name: string) => {
    if (copied.has(name)) return;
    copied.add(name);
    const installed = path.join(repoRoot, "node_modules", name);
    cpSync(installed, path.join(into, "node_modules", name), { recursive: true, dereference: true });
    dependenciesOf(installed, RUNTIME_DEPENDENCY_FIELDS).forEach(copy);
  };
  dependenciesOf(repoRoot, ROOT_RUNTIME_DEPENDENCY_FIELDS).forEach(copy);
}

/** A file at `revision`, or undefined when the revision doesn't have it. */
function show(repoRoot: string, revision: string, file: string): string | undefined {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", maxBuffer: GIT_BUFFER });
  if (!git("ls-tree", "--name-only", revision, "--", file).trim()) return undefined;
  return git("show", `${revision}:${file}`);
}

type Lockfile = { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> };

/** The version a lockfile resolved `name` to: `packages` in lockfile versions 2 and 3, `dependencies` in 1. */
export function lockedVersion(lock: Lockfile | undefined, name: string): string | undefined {
  return lock?.packages?.[`node_modules/${name}`]?.version ?? lock?.dependencies?.[name]?.version;
}

/** A commit's own dependencies and peer dependencies, at the versions its lockfile resolved, installed into `into`. */
function installDependencies(repoRoot: string, revision: string, staged: string, into: string): void {
  const manifest = JSON.parse(show(repoRoot, revision, "package.json") ?? "{}");
  const lockText = show(repoRoot, revision, "package-lock.json");
  const lock: Lockfile | undefined = lockText ? JSON.parse(lockText) : undefined;
  const declared: Record<string, string> = { ...manifest.peerDependencies, ...manifest.dependencies };
  const specs = Object.entries(declared).map(([name, range]) => {
    const locked = lockedVersion(lock, name);
    if (!locked) process.stderr.write(`${revision.slice(0, 10)}'s lockfile doesn't resolve ${name}, so installing ${range}\n`);
    return `${name}@${locked ?? range}`;
  });
  if (specs.length === 0) return;
  const prefix = path.join(staged, "dependencies");
  mkdirSync(prefix, { recursive: true });
  writeFileSync(path.join(prefix, "package.json"), "{}");
  execFileSync("npm", ["install", "--no-save", "--no-package-lock", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", prefix, ...specs], {
    stdio: "ignore"
  });
  cpSync(path.join(prefix, "node_modules"), path.join(into, "node_modules"), { recursive: true });
}

function compile(staged: string, outDir: string): void {
  const tsc = path.join(path.dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin/tsc");
  const tsconfig = path.join(staged, "tsconfig.json");
  writeFileSync(
    tsconfig,
    JSON.stringify({
      compilerOptions: {
        rewriteRelativeImportExtensions: true,
        target: "esnext",
        module: "esnext",
        moduleResolution: "bundler",
        noCheck: true,
        skipLibCheck: true,
        types: [],
        rootDir: ".",
        outDir
      },
      include: ["src/**/*.ts", `${TOOLING}/**/*.ts`, `${OWN_TOOLING}/**/*.ts`],
      exclude: ["**/*.test.ts", "**/*.d.ts"]
    })
  );
  try {
    execFileSync(process.execPath, [tsc, "-p", tsconfig], { stdio: "pipe" });
  } catch (error) {
    const { stdout } = error as { stdout?: Buffer };
    if (!stdout?.length) throw error;
    process.stderr.write(`TypeScript reported errors building ${path.basename(outDir)}, which may stop some subjects loading:\n${stdout}`);
  }
}

export function buildSides({ repoRoot, base, head, outDir, ownDependencies = false }: SideSources): Sides {
  const staging = mkdtempSync(path.join(os.tmpdir(), "bench-compare-"));
  const remove = () => {
    rmSync(outDir, { recursive: true, force: true });
    rmSync(staging, { recursive: true, force: true });
  };
  rmSync(outDir, { recursive: true, force: true });
  const built = (side: string) => path.join(outDir, side);
  const staged = (side: string) => path.join(staging, side);
  try {
    for (const [side, revision] of [
      ["a", base],
      ["b", head]
    ] as const) {
      if (revision) extractSource(repoRoot, revision, staged(side));
      else copySource(repoRoot, staged(side));
      if (side === "a") extractOwnTooling(repoRoot, base, staged(side));
      copyTooling(repoRoot, staged(side));
      compile(staged(side), built(side));
      if (revision && ownDependencies) installDependencies(repoRoot, revision, staged(side), built(side));
      else copyDependencies(repoRoot, built(side));
    }
    cpSync(built("a"), built("aPrime"), { recursive: true });
  } catch (error) {
    remove();
    throw error;
  }
  return { a: built("a"), aPrime: built("aPrime"), b: built("b"), sources: { a: staged("a"), b: staged("b") }, remove };
}

/**
 * A built side's subjects, or the error that stopped its subjects module
 * loading at all, with any `ownCopies` loaded from the side's own tooling.
 */
export async function loadSubjects(side: string, options: Omit<LoadOptions, "ownTooling"> = {}): Promise<LoadedSubjects | Error> {
  try {
    const module = await import(pathToFileURL(path.join(side, SUBJECTS_MODULE)).href);
    return await module.subjects({ ...options, ownTooling: path.join(side, OWN_TOOLING) });
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
