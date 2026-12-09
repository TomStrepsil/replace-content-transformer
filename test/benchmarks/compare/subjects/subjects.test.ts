import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { harnessesFailingOnBaseAlone, loadFailureOf, loadOf, subjects, type LoadedSubjects, type LoadFailure } from "./index.ts";

const { subjects: all, failures } = await subjects();
const PUBLIC_ENTRY_POINTS = ["../../../../src/index.ts", "../../../../src/adapters/web/index.ts", "../../../../src/adapters/node/index.ts"];

describe("bench:compare subjects", () => {
  it("have distinct ids", () => {
    const ids = all.map(({ id }) => id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it("drive the package only through its exported entry points, in the public-API suite", () => {
    const source = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
    const packageImports = [...source.matchAll(/(?:from |import\()"(\.\.\/[^"]*src\/[^"]*)"/g)].map(([, specifier]) => specifier);

    expect([...new Set(packageImports)].toSorted()).toEqual(PUBLIC_ENTRY_POINTS.toSorted());
  });

  it("load every harness module", () => {
    expect(failures).toEqual([]);
  });

  it("include every harness the harness index exports", async () => {
    const harnesses = Object.values(await import("../../harnesses/index.ts"));

    expect(all.filter(({ suite }) => suite === "algorithm")).toHaveLength(harnesses.length);
  });

  describe.each(all.map((subject) => [subject.id, subject] as const))("%s", (_id, subject) => {
    it.each(subject.scenarios.map((scenario) => [scenario.name, scenario] as const))(
      "passes its own output check, %s",
      async (_name, scenario) => {
        await expect(scenario.check()).resolves.toBeDefined();
      }
    );
  });
});

describe("bench:compare subjects, when a module doesn't load", () => {
  afterEach(() => {
    vi.doUnmock("../../regex-shapes/drive.ts");
    vi.doUnmock("../../../../src/adapters/web/index.ts");
    vi.resetModules();
  });

  async function loadWith(module: string) {
    vi.resetModules();
    vi.doMock(module, () => {
      throw new Error("doesn't load");
    });
    return (await import("./index.ts")).subjects();
  }

  it("leaves the other suites' subjects when a suite's own import doesn't load", async () => {
    const { subjects: loaded, failures: loadFailures } = await loadWith("../../regex-shapes/drive.ts");

    expect(loadFailures).toEqual([expect.objectContaining({ suite: "regex-shapes", module: "test/benchmarks/compare/subjects/regex-shapes.ts" })]);
    expect(new Set(loaded.map(({ suite }) => suite))).toEqual(new Set(["algorithm", "api"]));
  });

  it("records an entry point that doesn't load, leaving out the public-API subjects that use it", async () => {
    const { subjects: loaded, failures: loadFailures } = await loadWith("../../../../src/adapters/web/index.ts");

    expect(loadFailures).toEqual([expect.objectContaining({ module: "src/adapters/web/index.ts" })]);
    expect(loaded.filter(({ labels }) => labels[1]?.startsWith("web-"))).toEqual([]);
  });
});

describe("bench:compare subjects, from the public API", () => {
  it.each(["api/string-anchor/web-transformer/serial", "api/string-anchor/web-transformer-encoded/serial"])(
    "%s uses the byte transformer, not the text transformer that tells its era apart",
    (id) => {
      const { uses } = all.find((subject) => subject.id === id)!;

      expect(uses).not.toContainEqual(expect.objectContaining({ export: "ReplaceContentTextTransformer" }));
    }
  );
});

describe("loadFailureOf", () => {
  const subject = all.find(({ id }) => id === "api/string-anchor/web-transformer/serial")!;

  it.each<[string, LoadFailure]>([
    ["its suite", { module: "test/benchmarks/compare/subjects/api.ts", suite: "api", message: "" }],
    ["a module it uses", { module: "src/adapters/web/index.ts", message: "" }]
  ])("is the failure of %s", (_name, failure) => {
    expect(loadFailureOf(subject, [failure])).toBe(failure);
  });

  it("is none for another suite's or module's failure", () => {
    const others: LoadFailure[] = [
      { module: "test/benchmarks/compare/subjects/regex-shapes.ts", suite: "regex-shapes", message: "" },
      { module: "src/adapters/node/index.ts", message: "" }
    ];

    expect(loadFailureOf(subject, others)).toBeUndefined();
  });
});

describe("bench:compare subjects, loaded for one subject", () => {
  it("loads only the suite asked for", async () => {
    const { subjects: loaded } = await subjects({ only: { suite: "regex-shapes" } });

    expect(new Set(loaded.map(({ suite }) => suite))).toEqual(new Set(["regex-shapes"]));
  });

  it("loads only an algorithm subject's own harness module", async () => {
    const subject = all.find(({ suite }) => suite === "algorithm")!;
    const [{ module }] = subject.uses;

    const { subjects: loaded } = await subjects({ only: loadOf(subject) });

    expect(loaded.map(({ id }) => id)).toEqual(all.filter(({ uses }) => uses.some((use) => use.module === module)).map(({ id }) => id));
  });

  it("loads a whole suite for a subject outside the algorithm suite", () => {
    const subject = all.find(({ suite }) => suite === "api")!;

    expect(loadOf(subject)).toEqual({ suite: "api" });
  });
});

describe("bench:compare subjects, with harness modules from the side's own tooling", () => {
  const MODULE = "test/benchmarks/harnesses/regex-callback.ts";
  let ownTooling: string;

  beforeEach(() => {
    ownTooling = mkdtempSync(path.join(os.tmpdir(), "bench-compare-own-tooling-"));
  });
  afterEach(() => {
    rmSync(ownTooling, { recursive: true, force: true });
  });

  const load = () => subjects({ only: { suite: "algorithm", modules: [MODULE] }, ownTooling, ownCopies: [MODULE] });

  it("loads the side's own copy of a module in ownCopies", async () => {
    mkdirSync(path.join(ownTooling, "benchmarks/harnesses"), { recursive: true });
    writeFileSync(
      path.join(ownTooling, "benchmarks/harnesses/regex-callback.ts"),
      `export const OwnCopy = { name: "Own copy", isAsync: false, createSearchStrategy: () => ({}), createTransformer: () => ({}) };\n`
    );

    const loaded = await load();

    expect(loaded).toEqual(expect.objectContaining({ failures: [] }));
    expect(loaded.subjects.map(({ id }) => id)).toEqual(["algorithm/Own copy"]);
  });

  it("leaves a module the side has no copy of out, as new to the head, rather than failing", async () => {
    expect(await load()).toEqual({ subjects: [], failures: [] });
  });

  it("records the module as failing when the side's own copy doesn't load", async () => {
    mkdirSync(path.join(ownTooling, "benchmarks/harnesses"), { recursive: true });
    writeFileSync(path.join(ownTooling, "benchmarks/harnesses/regex-callback.ts"), `import "./missing.ts";\n`);

    expect((await load()).failures).toEqual([expect.objectContaining({ module: MODULE })]);
  });
});

describe("harnessesFailingOnBaseAlone", () => {
  const loadedWith = (...failures: LoadFailure[]): LoadedSubjects => ({ subjects: [], failures });
  const harness = { module: "test/benchmarks/harnesses/regex-callback.ts", message: "" };

  it("is a harness module that loads against the head but not the base", () => {
    expect(harnessesFailingOnBaseAlone(loadedWith(harness), loadedWith())).toEqual([harness.module]);
  });

  it.each<[string, LoadFailure[], LoadFailure[]]>([
    ["a harness module that loads against neither side", [harness], [harness]],
    ["a whole suite", [{ module: "test/benchmarks/compare/subjects/algorithm.ts", suite: "algorithm", message: "" }], []],
    ["an entry point", [{ module: "src/adapters/web/index.ts", message: "" }], []]
  ])("leaves out %s", (_name, onBase, onHead) => {
    expect(harnessesFailingOnBaseAlone(loadedWith(...onBase), loadedWith(...onHead))).toEqual([]);
  });
});
