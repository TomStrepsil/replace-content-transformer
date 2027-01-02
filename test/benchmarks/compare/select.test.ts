import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles, createSourceGraph, runtimesFor, selectSubjects, type SourceGraph } from "./select.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const WHOLE_PROGRAM_UNDER_COVERAGE_TIMEOUT_MS = 60_000;

describe("createSourceGraph(...).closureOf", () => {
  let graph: SourceGraph;
  beforeAll(async () => {
    graph = await createSourceGraph(repoRoot);
  }, WHOLE_PROGRAM_UNDER_COVERAGE_TIMEOUT_MS);
  afterAll(() => graph[Symbol.asyncDispose]());

  it("follows a named import through the barrels to the file declaring it, and on through what that file imports", async () => {
    const closure = await graph.closureOf([{ module: "src/index.ts", export: "RegexSearchStrategy" }]);

    expect(closure).toContain("src/search-strategies/regex/search-strategy.ts");
    expect(closure).toContain("src/search-strategies/held-text.ts");
  });

  it("leaves out what the barrels export that the import doesn't use", async () => {
    const closure = await graph.closureOf([{ module: "src/index.ts", export: "RegexSearchStrategy" }]);

    expect(closure).not.toContain("src/search-strategies/balanced-pair/search-strategy.ts");
    expect(closure).not.toContain("src/adapters/node/transform.ts");
  });

  it("includes the barrels a named import comes through, which could change what it resolves to", async () => {
    const closure = await graph.closureOf([{ module: "src/index.ts", export: "RegexSearchStrategy" }]);

    expect(closure).toContain("src/index.ts");
    expect(closure).toContain("src/search-strategies/regex/index.ts");
  });

  it("leaves out modules imported only for their types", async () => {
    const closure = await graph.closureOf([{ module: "src/adapters/node/index.ts", export: "ReplaceContentTransform" }]);

    expect(closure).toContain("src/adapters/node/transform.ts");
    expect(closure).not.toContain("src/engines/types.ts");
  });

  it("includes the whole of a module named without an export", async () => {
    const closure = await graph.closureOf([{ module: "test/benchmarks/harnesses/regex.ts" }]);

    expect(closure).toContain("test/benchmarks/harnesses/regex.ts");
    expect(closure).toContain("test/benchmarks/harnesses/engine-harness.ts");
    expect(closure).toContain("src/search-strategies/regex/search-strategy.ts");
  });

  it("throws for an export the module doesn't have", async () => {
    await expect(graph.closureOf([{ module: "src/index.ts", export: "NoSuchExport" }])).rejects.toThrow(
      "src/index.ts has no export NoSuchExport"
    );
  });
});

describe("selectSubjects", () => {
  const closures = new Map([
    ["regex", new Set(["src/search-strategies/regex/search-strategy.ts", "src/search-strategies/held-text.ts"])],
    ["anchor", new Set(["src/search-strategies/string-anchor/search-strategy.ts", "src/search-strategies/held-text.ts"])]
  ]);

  it("selects the subjects whose closure includes a changed file", () => {
    expect(selectSubjects([closures], ["src/search-strategies/regex/search-strategy.ts", "README.md"])).toEqual(["regex"]);
    expect(selectSubjects([closures], ["src/search-strategies/held-text.ts"])).toEqual(["regex", "anchor"]);
  });

  it("selects nothing when no closure includes a changed file", () => {
    expect(selectSubjects([closures], ["docs/CHANGELOG.md"])).toEqual([]);
  });

  it("ignores changes outside src/, which both sides share", () => {
    const withHarness = new Map([["harness", new Set(["test/benchmarks/harnesses/regex.ts", "src/index.ts"])]]);

    expect(selectSubjects([withHarness], ["test/benchmarks/harnesses/regex.ts"])).toEqual([]);
  });

  it("selects a subject whose closure on only one side includes a changed file", () => {
    const base = new Map([["regex", new Set(["src/search-strategies/regex/search-strategy.ts", "src/search-strategies/held-text.ts"])]]);
    const head = new Map([["regex", new Set(["src/search-strategies/regex/search-strategy.ts"])]]);

    expect(selectSubjects([base, head], ["src/search-strategies/held-text.ts"])).toEqual(["regex"]);
  });

  it("selects a subject only one side has, whatever changed", () => {
    const base = new Map([["regex", new Set(["src/search-strategies/regex/search-strategy.ts"])]]);
    const head = new Map([...closures]);

    expect(selectSubjects([base, head], ["docs/CHANGELOG.md"])).toEqual(["anchor"]);
  });
});

describe("runtimesFor", () => {
  const strategy = "src/search-strategies/regex/search-strategy.ts";
  const engine = "src/engines/serial-transform-engine.ts";
  const running = (...files: string[]) => new Map([["regex", new Set([strategy, ...files])]]);

  it.each([
    "src/adapters/web/transformer.ts",
    engine,
    "src/join-text.ts",
    "src/search-strategies/held-text.ts",
    "src/search-strategies/string-anchor/partial-match-length.ts"
  ])("is every runtime when %s changes and a subject runs it", (file) => {
    const closures = running(file);

    expect(runtimesFor([closures, closures], ["README.md", file])).toBe("all");
  });

  it("is Node alone when no changed file is known to vary by runtime", () => {
    const closures = running(engine);

    expect(runtimesFor([closures, closures], [strategy])).toBe("node");
  });

  it.each([
    ["a README", "src/engines/lookahead-transform-engine/README.md"],
    ["a test", "src/engines/serial-transform-engine.cancel.test.ts"],
    ["a module imported only for its types", "src/engines/types.ts"]
  ])("is Node alone when %s under src/engines/, which no subject runs, changes alongside strategy code", (_, file) => {
    const closures = running(engine);

    expect(runtimesFor([closures, closures], [strategy, file])).toBe("node");
  });

  it("is every runtime when only one side's closure includes the changed engine file", () => {
    expect(runtimesFor([running(engine), running()], [engine])).toBe("all");
    expect(runtimesFor([running(), running(engine)], [engine])).toBe("all");
  });

  it("is Node alone when only a subject one side doesn't have, which isn't measured, runs the changed engine file", () => {
    const withNewSubject = new Map([...running(), ["new", new Set([engine])]]);

    expect(runtimesFor([running(), withNewSubject], [strategy, engine])).toBe("node");
    expect(runtimesFor([withNewSubject, running()], [strategy, engine])).toBe("node");
  });
});

describe("changedFiles", () => {
  const before = "src/engines/engine.ts";
  const after = "src/engine.ts";
  let repo: string;
  let base: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8"
    }).trim();

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), "bench-compare-changed-"));
    git("init", "--quiet");
    git("config", "diff.renames", "true");
    mkdirSync(path.join(repo, "src/engines"), { recursive: true });
    writeFileSync(path.join(repo, before), "export const engine = 1;\n");
    git("add", "--all");
    git("commit", "--quiet", "--message", "Add an engine");
    base = git("rev-parse", "HEAD");
    renameSync(path.join(repo, before), path.join(repo, after));
    git("add", "--all");
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("lists a file renamed between two commits at both paths", () => {
    git("commit", "--quiet", "--message", "Move the engine");

    expect(changedFiles(repo, base, "HEAD").sort()).toEqual([after, before]);
  });

  it("lists a file renamed in the working tree at both paths", () => {
    expect(changedFiles(repo, base).sort()).toEqual([after, before]);
  });
});
