import { fileURLToPath } from "node:url";
import { createSourceGraph, runtimesFor, selectSubjects, type SourceGraph } from "./select.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const WHOLE_PROGRAM_UNDER_COVERAGE_TIMEOUT_MS = 60_000;

describe("createSourceGraph(...).closureOf", () => {
  let graph: SourceGraph;
  beforeAll(() => {
    graph = createSourceGraph(repoRoot);
  }, WHOLE_PROGRAM_UNDER_COVERAGE_TIMEOUT_MS);

  it("follows a named import through the barrels to the file declaring it, and on through what that file imports", () => {
    const closure = graph.closureOf([{ module: "src/index.ts", export: "RegexSearchStrategy" }]);

    expect(closure).toContain("src/search-strategies/regex/search-strategy.ts");
    expect(closure).toContain("src/search-strategies/held-text.ts");
  });

  it("leaves out what the barrels export that the import doesn't use", () => {
    const closure = graph.closureOf([{ module: "src/index.ts", export: "RegexSearchStrategy" }]);

    expect(closure).not.toContain("src/search-strategies/balanced-pair/search-strategy.ts");
    expect(closure).not.toContain("src/adapters/node/transform.ts");
  });

  it("includes the barrels a named import comes through, which could change what it resolves to", () => {
    const closure = graph.closureOf([{ module: "src/index.ts", export: "RegexSearchStrategy" }]);

    expect(closure).toContain("src/index.ts");
    expect(closure).toContain("src/search-strategies/regex/index.ts");
  });

  it("leaves out modules imported only for their types", () => {
    const closure = graph.closureOf([{ module: "src/adapters/node/index.ts", export: "ReplaceContentTransform" }]);

    expect(closure).toContain("src/adapters/node/transform.ts");
    expect(closure).not.toContain("src/engines/types.ts");
  });

  it("includes the whole of a module named without an export", () => {
    const closure = graph.closureOf([{ module: "test/benchmarks/harnesses/regex.ts" }]);

    expect(closure).toContain("test/benchmarks/harnesses/regex.ts");
    expect(closure).toContain("test/benchmarks/harnesses/engine-harness.ts");
    expect(closure).toContain("src/search-strategies/regex/search-strategy.ts");
  });

  it("throws for an export the module doesn't have", () => {
    expect(() => graph.closureOf([{ module: "src/index.ts", export: "NoSuchExport" }])).toThrow(
      "src/index.ts has no export NoSuchExport"
    );
  });
});

describe("selectSubjects", () => {
  const closures = new Map([
    ["regex", new Set(["src/search-strategies/regex/search-strategy.ts", "src/search-strategies/held-text.ts"])],
    ["anchor", new Set(["src/search-strategies/looped-indexOf-anchored/search-strategy.ts", "src/search-strategies/held-text.ts"])]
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
  it.each([
    "src/adapters/web/transformer.ts",
    "src/engines/serial-transform-engine.ts",
    "src/search-strategies/join-text.ts",
    "src/search-strategies/looped-indexOf-anchored/partial-match-length.ts"
  ])("is every runtime when %s changes", (file) => {
    expect(runtimesFor(["README.md", file])).toBe("all");
  });

  it("is Node alone when no changed file is known to vary by runtime", () => {
    expect(runtimesFor(["src/search-strategies/regex/search-strategy.ts"])).toBe("node");
  });
});
