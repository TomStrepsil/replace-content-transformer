import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { version as typescriptVersion } from "typescript";
import type { EraName } from "../subjects/eras.ts";
import { eraOfCommit, failureOf, mergingPr, shardsOf } from "./commits.ts";
import { harnessFiles, measurementPackages } from "./harness.ts";
import { changesOf, chartsOf, markersOf, pageOf, releaseOf, releasePoints } from "./page.ts";
import { POINT_SCHEMA_VERSION, type Image, type Point, type PointResult } from "./point.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const WHOLE_PROGRAM_UNDER_COVERAGE_TIMEOUT_MS = 60_000;

const machine = { cpu: "x", cores: 4, arch: "arm64", platform: "linux" };
const image: Image = { node: "24.20.0", valgrind: "3.26.0-0codspeed14", context: "0123456789abcdef", arch: "arm64" };

const result = (subject: string, scenario = "64 B chunks", cycles = 100): PointResult => ({
  subject,
  scenario,
  shortStream: false,
  cycles,
  instructions: cycles * 2
});

function point(
  sha: string,
  position: number,
  { era = "v4" as EraName, results = [] as PointResult[], gaps = [] as Point["gaps"], context = image.context, subject = "[1] Change (#7)", pr = 7 } = {}
): Point {
  return {
    schemaVersion: POINT_SCHEMA_VERSION,
    commit: { sha, parent: `${sha}-parent`, position, date: "2026-01-01T00:00:00Z", subject, version: "4.0.0", era, pr },
    image: { ...image, context },
    harness: "fedcba9876543210",
    machine,
    measuredAt: "2026-12-03T00:00:00Z",
    results,
    gaps
  };
}

const releases = [
  { tag: "v2.0.0", position: 6 },
  { tag: "v1.0.0", position: 3 }
];

describe("eraOfCommit", () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8"
    }).trim();

  function commitDeclaring(...names: string[]): string {
    writeFileSync(path.join(repo, "src/index.ts"), names.map((name) => `export class ${name} {}\n`).join(""));
    git("add", "--all");
    git("commit", "--quiet", "--message", names.join(", "));
    return git("rev-parse", "HEAD");
  }

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), "history-eras-"));
    mkdirSync(path.join(repo, "src"));
    git("init", "--quiet");
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it.each([
    [["FunctionReplacementProcessor"], "v1"],
    [["FunctionReplacementProcessor", "SyncReplacementTransformEngine"], "v2–v3"],
    [["SyncReplacementTransformEngine", "SerialTransformEngine"], "v4"]
  ])("puts a commit declaring %j in the %s API era", (names, era) => {
    expect(eraOfCommit(repo, commitDeclaring(...names))).toBe(era);
  });

  it("throws for a commit that declares no engine", () => {
    expect(() => eraOfCommit(repo, commitDeclaring("SerialTransformEngineOptions"))).toThrow("its API era is unknown");
  });

  it("throws for a revision the repository doesn't have", () => {
    commitDeclaring("SerialTransformEngine");

    expect(() => eraOfCommit(repo, "v3.0.2")).toThrow("git grep at v3.0.2 failed");
  });
});

describe("failureOf", () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8"
    }).trim();

  beforeEach(() => {
    repo = mkdtempSync(path.join(os.tmpdir(), "history-failure-"));
    git("init", "--quiet");
  });
  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  it("places a failed commit in the first-parent history, with its subject, PR and error", () => {
    git("commit", "--quiet", "--allow-empty", "--message", "Initial commit");
    git("commit", "--quiet", "--allow-empty", "--message", "[12] Change");
    const sha = git("rev-parse", "HEAD");

    expect(failureOf(repo, sha, "simulating failed", 34)).toEqual({ sha, position: 2, subject: "[12] Change", pr: 34, error: "simulating failed" });
  });
});

describe("harnessFiles", () => {
  it(
    "covers the API drivers and the workers that run them, but not the package they measure",
    async () => {
      const files = await harnessFiles(repoRoot);

      expect(files).toEqual(
        expect.arrayContaining(["test/benchmarks/compare/subjects/api.ts", "test/benchmarks/compare/worker.ts", "test/benchmarks/compare/simulation/worker.ts"])
      );
      expect(files.filter((file) => file.startsWith("src/"))).toEqual([]);
    },
    WHOLE_PROGRAM_UNDER_COVERAGE_TIMEOUT_MS
  );
});

describe("measurementPackages", () => {
  it("gives the installed version of the instrumentation and of the compiler that builds each commit", () => {
    expect(measurementPackages()).toEqual({ "@codspeed/core": expect.stringMatching(/^\d+\.\d+\.\d+/), typescript: typescriptVersion });
  });
});

describe("mergingPr", () => {
  const pull = (number: number, merge_commit_sha: string | null, merged_at: string | null = "2026-01-01T00:00:00Z") => ({ number, merge_commit_sha, merged_at });

  it("is the merged PR whose merge commit is the commit, not one that only contains it", () => {
    expect(mergingPr("abc", [pull(3, "def"), pull(4, "abc")])).toBe(4);
  });

  it("is undefined when no merged PR has the commit as its merge commit", () => {
    expect(mergingPr("abc", [pull(5, "abc", null), pull(6, "def")])).toBeUndefined();
  });
});

describe("markersOf", () => {
  it("marks where the API era changes and where the simulation image changes", () => {
    const points = [point("a", 1, { era: "v2–v3" }), point("b", 2), point("c", 3, { context: "fedcba9876543210" })];

    expect(markersOf(points)).toEqual([
      { sha: "b", kind: "era", text: "v4 API" },
      { sha: "c", kind: "image", text: "Node 24.20.0, valgrind 3.26.0-0codspeed14, image fedcba9" }
    ]);
  });
});

describe("chartsOf", () => {
  it("gives a chart per subject, grouped by adapter, with a series per scenario", () => {
    const [chart] = chartsOf([point("a", 1, { results: [result("api/regex/node-transform/serial"), result("api/regex/node-transform/serial", "short stream")] })], []);

    expect(chart).toMatchObject({ subject: "api/regex/node-transform/serial", adapter: "node-transform", title: "regex, serial" });
    expect(chart.series.map(({ scenario }) => scenario)).toEqual(["64 B chunks", "short stream"]);
  });

  it("marks where a commit's output was wrong, but not where it can't express the subject", () => {
    const subject = "api/regex/node-transform/serial";
    const points = [
      point("a", 1, { results: [result(subject)] }),
      point("b", 2, { gaps: [{ subject, scenario: "64 B chunks", reason: "invalid", detail: "on the base: wrong output" }] }),
      point("c", 3, { gaps: [{ subject: "api/regex/web-stream/serial", reason: "new" }] })
    ];

    expect(chartsOf(points, [])[0].gaps).toEqual([{ sha: "b", position: 2, scenario: "64 B chunks", reason: "on the base: wrong output" }]);
  });

  it("labels each point with the release that first shipped it", () => {
    const subject = "api/regex/node-transform/serial";
    const points = [point("a", 1, { results: [result(subject)] }), point("b", 5, { results: [result(subject)] }), point("c", 7, { results: [result(subject)] })];

    expect(chartsOf(points, releases)[0].series[0].points.map(({ release }) => release)).toEqual(["v1.0.0", "v2.0.0", "unreleased"]);
  });
});

describe("changesOf", () => {
  const subject = "api/regex/node-transform/serial";

  it("gives each scenario's change from the point before, over the scenarios with a result at both", () => {
    const points = [
      point("a", 1, { results: [result(subject, "64 B chunks", 100), result(subject, "short stream", 100)] }),
      point("b", 2, { results: [result(subject, "64 B chunks", 125), result(subject, "1 KiB chunks", 100)] })
    ];

    expect(changesOf(points, [])[1]).toMatchObject({ sha: "b", since: "a", changes: [{ subject, scenario: "64 B chunks", change: 0.25 }] });
  });

  it("compares neither the first point nor the first in a new simulation image", () => {
    const points = [point("a", 1, { results: [result(subject)] }), point("b", 2, { results: [result(subject)], context: "fedcba9876543210" })];

    expect(changesOf(points, []).map(({ uncompared, changes }) => ({ uncompared, changes }))).toEqual([
      { uncompared: "first", changes: [] },
      { uncompared: "image", changes: [] }
    ]);
  });

  it("labels each commit with the release that first shipped it", () => {
    const points = [point("a", 1), point("b", 5), point("c", 7)];

    expect(changesOf(points, releases).map(({ release }) => release)).toEqual(["v1.0.0", "v2.0.0", "unreleased"]);
  });
});

describe("releaseOf", () => {
  it.each([
    [1, "v1.0.0"],
    [3, "v1.0.0"],
    [4, "v2.0.0"],
    [7, "unreleased"]
  ])("labels the commit at position %i with the first release to ship it, %s", (position, release) => {
    expect(releaseOf(position, releases)).toBe(release);
  });
});

describe("releasePoints", () => {
  it("puts each release at the last point at or before it", () => {
    const points = [point("a", 1), point("b", 5)];

    expect(releasePoints(points, [{ tag: "v2.0.0", position: 6 }, { tag: "v1.0.0", position: 3 }])).toEqual([
      { tag: "v2.0.0", sha: "b", position: 5 },
      { tag: "v1.0.0", sha: "a", position: 1 }
    ]);
  });
});

describe("pageOf", () => {
  it("embeds the data without a closing tag breaking out of its script", () => {
    const html = pageOf([point("a", 1, { subject: "[1] </script> (#2)" })], { failures: [], releases: [], repository: "https://example.test" });

    expect(html.match(/<\/script>/g)).toHaveLength(2);
  });
});

describe("shardsOf", () => {
  it("deals commits round-robin, so each shard spans the history", () => {
    expect(shardsOf(["a", "b", "c", "d", "e"], 2)).toEqual([["a", "c", "e"], ["b", "d"]]);
  });

  it("makes no more shards than commits", () => {
    expect(shardsOf(["a"], 8)).toEqual([["a"]]);
  });
});
