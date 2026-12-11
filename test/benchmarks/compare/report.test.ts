import { analyse, html, markdown, ONE_PROCESS_WARNING, type ComparisonContext, type PairResult, type WallClockPairResult } from "./report.ts";
import type { MeasuredPair, SimulatedPair, SimulationResult, SteadyStateCost, WorkerResult } from "./protocol.ts";
import type { RuntimeName } from "./runtime.ts";

const context: ComparisonContext = {
  base: { ref: "origin/main", sha: "aaaa" },
  head: { ref: "working tree", sha: "bbbb" },
  floor: Math.log(1.02),
  budgetSeconds: 300,
  processes: 1,
  firstSeed: 7,
  failedProcesses: [],
  notInstalled: []
};
const machine = { cpu: "Test CPU", cores: 4, arch: "arm64", platform: "linux" };
const counts = { outputChunks: 10, peakHeld: 7 };

function pair(subject: string, scenario: string, ratios: number[], { held = 7 } = {}): MeasuredPair {
  return {
    subject,
    scenario,
    shortStream: false,
    rounds: ratios.map((ratio, index) => ({ a: 100, b: 100 * ratio, aPrime: index % 2 ? 100.1 : 99.9 })),
    counts: { a: counts, b: { ...counts, peakHeld: held } }
  };
}

function result(runtime: RuntimeName, pairs: MeasuredPair[]): WorkerResult {
  return { runtime, version: "1.0.0", machine, pairs, unpaired: [], loads: {} };
}

function wallClock(result: PairResult): WallClockPairResult {
  if (result.method !== "wall clock") throw new Error("expected a pair measured by wall clock");
  return result;
}

const simulatedCost = (cycles: number) => ({ instructions: cycles / 200, cycles });
const unsteady = (why: string): SteadyStateCost => ({ a: simulatedCost(1e6), b: simulatedCost(1.05e6), unsteady: why });

function simulatedPair(subject: string, scenario: string, ratio: number, optimised?: number | "failed" | SteadyStateCost): SimulatedPair {
  return {
    subject,
    scenario,
    shortStream: false,
    cost: { a: simulatedCost(1e6), b: simulatedCost(1e6 * ratio) },
    ...(optimised === "failed" && { optimised: { failure: "exited with status 1" } }),
    ...(typeof optimised === "number" && { optimised: { a: simulatedCost(1e6), b: simulatedCost(1e6 * optimised) } }),
    ...(typeof optimised === "object" && { optimised }),
    counts: { a: counts, b: counts }
  };
}

function simulation(pairs: SimulatedPair[], unpaired: SimulationResult["unpaired"] = []): SimulationResult {
  return { version: "24.0.0", valgrind: "3.26.0", machine, floor: Math.log(1.005), optimisedFloor: Math.log(1.02), pairs, unpaired };
}

const regressing = [1.3, 1.31, 1.29, 1.3, 1.3, 1.31];
const improving = [0.8, 0.79, 0.81, 0.8, 0.8, 0.8];
const unchanged = [1, 1.001, 0.999, 1, 1, 1];

describe("analyse", () => {
  it("pools a pair's rounds across the processes of one runtime", () => {
    const comparison = analyse(
      [result("node", [pair("s", "x", regressing)]), result("node", [pair("s", "x", regressing)])],
      context
    );

    expect(comparison.pairs).toHaveLength(1);
    expect(wallClock(comparison.pairs[0]).rounds).toHaveLength(12);
  });

  it("keeps each runtime's pairs apart", () => {
    const comparison = analyse([result("node", [pair("s", "x", regressing)]), result("bun", [pair("s", "x", improving)])], context);

    expect(comparison.pairs.map(({ runtime, verdict }) => [runtime, verdict])).toEqual([
      ["node", "regressed"],
      ["bun", "improved"]
    ]);
  });

  it("reports a pair the budget ran out before as unmeasured", () => {
    const comparison = analyse([result("node", [pair("s", "x", [])])], context);

    expect(comparison.pairs).toEqual([]);
    expect(comparison.unpaired).toEqual([
      { subject: "s", scenario: "x", reason: "unmeasured", detail: "the budget ran out before a whole cycle of its rounds", runtime: "node" }
    ]);
  });

  it("reports a pair no process measured a whole cycle of as unmeasured, however far apart B and A are", () => {
    const comparison = analyse([result("node", [pair("s", "x", [1.3, 1.3])]), result("node", [pair("s", "x", [1.3, 1.3])])], context);

    expect(comparison.pairs).toEqual([]);
    expect(comparison.unpaired.map(({ reason }) => reason)).toEqual(["unmeasured"]);
  });

  it("is inconclusive when a process's own B/A disagrees with the pooled rounds, with each process's B/A", () => {
    const steadyAt = (count: number, ratio: number) => Array(count).fill(ratio);
    const [disagreeing] = analyse(
      [result("node", [pair("s", "x", steadyAt(60, 1.05))]), result("node", [pair("s", "x", steadyAt(6, 1))])],
      context
    ).pairs;

    expect(disagreeing).toMatchObject({ verdict: "inconclusive", processesDisagree: true });
    expect(wallClock(disagreeing).processRatios.map((ratio) => ratio.toFixed(2))).toEqual(["1.05", "1.00"]);
  });

  it("is inconclusive when only one of two processes measured a whole cycle, however far apart B and A are", () => {
    const [judged] = analyse([result("node", [pair("s", "x", regressing)]), result("node", [pair("s", "x", [])])], { ...context, processes: 2 }).pairs;

    expect(judged).toMatchObject({ verdict: "inconclusive", tooFewProcesses: true });
  });

  it("gives B over A as a ratio, with its interval", () => {
    const [{ ratio }] = analyse([result("node", [pair("s", "x", unchanged)])], context).pairs;

    expect(ratio.estimate).toBeCloseTo(1, 2);
    expect(ratio.low).toBeLessThan(ratio.estimate);
    expect(ratio.high).toBeGreaterThan(ratio.estimate);
  });
});

describe("analyse, with simulation", () => {
  it("classifies a simulated pair by the floor alone, since it repeats far inside it", () => {
    const { pairs } = analyse(
      [],
      context,
      simulation([simulatedPair("s", "slower", 1.006), simulatedPair("s", "faster", 0.994), simulatedPair("s", "same", 1.004)])
    );

    expect(pairs.map(({ scenario, verdict }) => [scenario, verdict])).toEqual([
      ["slower", "regressed"],
      ["faster", "improved"],
      ["same", "within noise"]
    ]);
  });

  it("says how a simulated change fared with optimisation on, against the optimised floor", () => {
    const { pairs } = analyse(
      [],
      context,
      simulation([
        simulatedPair("s", "holds", 1.1, 1.03),
        simulatedPair("s", "fades", 1.1, 1.01),
        simulatedPair("s", "reverses", 1.1, 0.97),
        simulatedPair("s", "failed", 1.1, "failed")
      ])
    );

    expect(pairs.map((pair) => pair.method === "simulation" && pair.optimised && ("failure" in pair.optimised ? "failed" : "outcome" in pair.optimised ? pair.optimised.outcome : pair.optimised))).toEqual([
      "holds",
      "within noise",
      "reverses",
      "failed"
    ]);
  });

  it("gives no verdict with optimisation on for a pair with no steady state, only why", () => {
    const why = "B/A moved from 0.950x to 1.050x between 1000 and 2000 runs";
    const { pairs } = analyse([], context, simulation([simulatedPair("s", "x", 1.1, unsteady(why))]));

    expect(pairs[0].method === "simulation" && pairs[0].optimised).toEqual({ unsteady: why });
  });

  it("puts simulation's pairs and those it couldn't compare on Node", () => {
    const comparison = analyse(
      [result("bun", [pair("s", "x", unchanged)])],
      context,
      simulation([simulatedPair("s", "x", 1)], [{ subject: "t", reason: "new" }])
    );

    expect(comparison.pairs.map(({ runtime, method }) => [runtime, method])).toEqual([
      ["node", "simulation"],
      ["bun", "wall clock"]
    ]);
    expect(comparison.unpaired).toEqual([{ subject: "t", reason: "new", runtime: "node" }]);
  });
});

describe("markdown", () => {
  const summary = markdown(
    analyse(
      [
        result("node", [pair("s", "small", [1.1, 1.1, 1.11, 1.1, 1.1, 1.1]), pair("s", "large", regressing), pair("t", "x", unchanged, { held: 9 })]),
        result("bun", [pair("s", "large", improving)])
      ],
      context
    )
  );

  it("lists regressions beyond noise, largest first, with their scenario", () => {
    const hotspots = summary.split("**Regressions beyond noise**")[1].split("\n\n")[1].split("\n");

    expect(hotspots.map((line) => line.split(":")[0])).toEqual(["- s, large, node", "- s, small, node"]);
  });

  it("flags a subject that improves on one runtime and regresses on another", () => {
    expect(summary).toContain("- s: improves on bun, regresses on node");
  });

  it("has a row per subject and runtime with the geometric mean and the scenarios at each end of the range", () => {
    expect(summary).toMatch(/\| 🔺 s \| node \| 1\.20x \| 1\.10x \(small\) – 1\.30x \(large\) \|/);
  });

  it("shows only the work counters that changed", () => {
    expect(summary).toContain("| t | node | 1.00x | 1.00x (x) – 1.00x (x) | – | x: held 7 → 9 |");
  });

  it("lists the pairs whose processes disagree, with each process's B/A", () => {
    const disagreeing = markdown(
      analyse([result("node", [pair("s", "x", Array(60).fill(1.05))]), result("node", [pair("s", "x", Array(6).fill(1))])], context)
    );

    expect(disagreeing).toContain("- s, x, node: B/A 1.05x pooled, 1.05x, 1.00x by process");
  });

  it("warns that verdicts are provisional with one process per runtime", () => {
    expect(markdown(analyse([result("node", [pair("s", "x", unchanged)])], context))).toContain(ONE_PROCESS_WARNING);
  });

  it("doesn't warn about one process per runtime with more", () => {
    expect(markdown(analyse([result("node", [pair("s", "x", unchanged)])], { ...context, processes: 2 }))).not.toContain(ONE_PROCESS_WARNING);
  });

  it("says why nothing was measured, in place of an empty table", () => {
    const reason = "No subject uses a file under `src/` changed since the base, so nothing was measured.";

    expect(markdown(analyse([], { ...context, nothingMeasured: reason }))).toBe(
      `### Performance: \`working tree\` against \`origin/main\`\n\n${reason}\n`
    );
  });

  it("escapes a scenario's markdown characters, so a pipe in it stays within its table cell", () => {
    const escaped = markdown(analyse([result("node", [pair("s", "alternation — /a|b*/", unchanged)])], context));

    expect(escaped).toContain("| s | node | 1.00x | 1.00x (alternation — /a\\|b\\*/) – 1.00x (alternation — /a\\|b\\*/) |");
  });

  it("escapes the CPU name's markdown characters", () => {
    const measured = { ...result("node", [pair("s", "x", unchanged)]), machine: { ...machine, cpu: "CPU <x>" } };

    expect(markdown(analyse([measured], context))).toContain("on CPU \\<x\\> (4 cores");
  });

  it("leaves a backslash before a letter as it is", () => {
    const escaped = markdown(analyse([result("node", [pair("s", "/\\d/", unchanged)])], context));

    expect(escaped).toContain("1.00x (/\\d/)");
  });

  it("counts the pairs measured in only one of the processes a verdict needs", () => {
    const shortOfProcesses = markdown(analyse([result("node", [pair("s", "x", regressing)])], { ...context, processes: 2 }));

    expect(shortOfProcesses).toContain("**1 pair(s) measured in only one process**");
  });

  it("gives a simulated regression's ratio with optimisation off and on", () => {
    const simulated = markdown(analyse([], context, simulation([simulatedPair("s", "x", 1.12, 1.005)])));

    expect(simulated).toContain("- s, x, node, simulated: 1.120x unoptimised; optimised 1.005x, within noise, so it may matter less once optimised");
  });

  it("says a simulated regression with no steady state with optimisation on is judged unoptimised, and why", () => {
    const why = "the head's cost rose 3.0% between 1000 and 2000 runs";
    const simulated = markdown(analyse([], context, simulation([simulatedPair("s", "x", 1.12, unsteady(why))])));

    expect(simulated).toContain(`- s, x, node, simulated: 1.120x unoptimised; optimised, no steady state (${why}), so judged unoptimised`);
  });

  it("labels a simulated row apart from a wall clock row, with its ratios to three places", () => {
    const simulated = markdown(analyse([], context, simulation([simulatedPair("s", "x", 1.0123)])));

    expect(simulated).toContain("| 🔺 s | node, simulated | 1.012x | 1.012x (x) – 1.012x (x) |");
  });

  it("doesn't warn about one process per runtime when no runtime was measured by wall clock", () => {
    expect(markdown(analyse([], context, simulation([simulatedPair("s", "x", 1)])))).not.toContain(ONE_PROCESS_WARNING);
  });

  it("lists the processes that failed", () => {
    const failed = { ...context, failedProcesses: [{ runtime: "bun" as const, process: 1, detail: "exited with status 1" }] };

    expect(markdown(analyse([result("node", [pair("s", "x", unchanged)])], failed))).toContain("- bun, process 1: exited with status 1");
  });

  it("gives the first process's seed, so the order can be replayed", () => {
    expect(markdown(analyse([result("node", [pair("s", "x", unchanged)])], context))).toContain("300 s budget, first seed 7.");
  });

  it("names the runtimes the change needs that aren't installed", () => {
    const missing = { ...context, notInstalled: ["bun" as const, "deno" as const] };

    expect(markdown(analyse([result("node", [pair("s", "x", unchanged)])], missing))).toContain("**Not measured on bun, deno**");
  });

  it("names the harnesses the base ran its own copy of", () => {
    const ownCopies = { ...context, ownCopies: ["test/benchmarks/harnesses/regex-callback.ts"] };

    expect(markdown(analyse([result("node", [pair("s", "x", unchanged)])], ownCopies))).toContain(
      "**Measured with the base's own harnesses**: these don't load against the base, so the base ran its own copy of each, and any change to them is counted as a change in cost:\n\n- test/benchmarks/harnesses/regex-callback.ts"
    );
  });
});

describe("html", () => {
  it("puts a scenario's runtimes in rows under one scenario cell", () => {
    const page = html(analyse([result("node", [pair("s", "x", unchanged)]), result("bun", [pair("s", "x", unchanged)])], context));

    expect(page).toContain('<th scope="rowgroup" rowspan="2" class="scenario">x</th><td>node</td>');
  });

  it("renders the summary as HTML, in place of its markdown", () => {
    const page = html(analyse([result("node", [pair("s", "alternation — /a|b*/", regressing)])], context));

    expect(page).toContain("<strong>Regressions beyond noise</strong>");
    expect(page).toContain("<td>1.30x (alternation — /a|b*/) – 1.30x (alternation — /a|b*/)</td>");
  });

});
