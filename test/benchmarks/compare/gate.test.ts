import { gate, sameCodeTally, wallClockReport, type GateConfig } from "./gate.ts";
import type { Comparison, OptimisedOutcome, PairResult, SimulatedPairResult, WallClockPairResult } from "./report.ts";
import type { RuntimeName } from "./runtime.ts";

const config: GateConfig = { simulationThreshold: 0.005, wallClock: { threshold: 0.05, shortStreamThreshold: 0.1 } };
const counts = { a: { outputChunks: 1, peakHeld: 0 }, b: { outputChunks: 1, peakHeld: 0 } };
const exactly = (value: number) => ({ estimate: value, low: value, high: value });
const steady = (ratio: number, outcome: OptimisedOutcome) => ({ ratio, outcome });
const unsteady = (earlier: number, later: number) => ({ unsteady: `B/A moved from ${earlier.toFixed(3)}x to ${later.toFixed(3)}x between 1000 and 2000 runs` });

function simulated(ratio: number, { optimised, scenario = "64 B chunks" }: { optimised?: SimulatedPairResult["optimised"]; scenario?: string } = {}): SimulatedPairResult {
  return {
    method: "simulation",
    runtime: "node",
    subject: "api/regex/web-text-transformer/serial",
    scenario,
    shortStream: false,
    ratio: exactly(ratio),
    band: { low: 1 / 1.005, high: 1.005 },
    verdict: ratio > 1.005 ? "regressed" : ratio < 1 / 1.005 ? "improved" : "within noise",
    counts,
    cycles: { a: 100, b: 100 * ratio },
    instructions: { a: 100, b: 100 * ratio },
    ...(optimised && { optimised })
  };
}

function wallClock(ratio: number, verdict: PairResult["verdict"], { runtime = "bun" as RuntimeName, shortStream = false } = {}): WallClockPairResult {
  return {
    method: "wall clock",
    runtime,
    subject: "api/regex/web-text-transformer/serial",
    scenario: "64 B chunks",
    shortStream,
    ratio: { estimate: ratio, low: ratio - 0.01, high: ratio + 0.01 },
    band: { low: 0.98, high: 1.02 },
    verdict,
    counts,
    rounds: [],
    aa: exactly(1),
    processRatios: [ratio, ratio],
    processesDisagree: false,
    tooFewProcesses: false,
    interaction: false,
    nanoseconds: { a: exactly(100), b: exactly(100 * ratio) }
  };
}

function comparison(pairs: PairResult[], extra: Partial<Comparison> = {}): Comparison {
  return {
    schemaVersion: 2,
    base: { ref: "base", sha: "aaaa" },
    head: { ref: "working tree", sha: "bbbb" },
    floor: Math.log(1.02),
    budgetSeconds: 0,
    processes: 2,
    firstSeed: 1,
    failedProcesses: [],
    notInstalled: [],
    simulation: { floor: Math.log(1.005), optimisedFloor: Math.log(1.02), valgrind: "3.26.0-0codspeed14" },
    runtimes: [{ name: "node", method: "simulation", version: "24.20.0", machine: { cpu: "x", cores: 4, arch: "arm64", platform: "linux" } }],
    pairs,
    unpaired: [],
    ...extra
  };
}

describe("gate", () => {
  it("fails on a simulated regression above the threshold", () => {
    expect(gate(comparison([simulated(1.01)]), config, { accepted: false }).failed).toBe(true);
  });

  it("passes a simulated regression within the threshold", () => {
    expect(gate(comparison([simulated(1.008)]), { ...config, simulationThreshold: 0.01 }, { accepted: false }).failed).toBe(false);
  });

  it.each<[string, number, "reverses" | "within noise"]>([
    ["beyond its floor", 0.97, "reverses"],
    ["within its floor", 0.99, "within noise"]
  ])("passes a simulated regression that optimisation on measures faster, %s", (_name, ratio, outcome) => {
    const regression = simulated(1.01, { optimised: steady(ratio, outcome) });

    expect(gate(comparison([regression]), config, { accepted: false }).failed).toBe(false);
  });

  it("passes a simulated regression that optimisation on measures within the threshold", () => {
    const regression = simulated(1.006, { optimised: steady(1.005, "within noise") });

    expect(gate(comparison([regression]), config, { accepted: false }).failed).toBe(false);
  });

  it("passes a simulated improvement that optimisation on measures slower than the threshold, within its floor", () => {
    const improvement = simulated(0.97, { optimised: steady(1.01, "within noise") });

    expect(gate(comparison([improvement]), config, { accepted: false }).failed).toBe(false);
  });

  it("lists, under a note, with both figures, a simulated improvement it passed within its optimised floor", () => {
    const improvement = simulated(0.97, { optimised: steady(1.01, "within noise") });

    const { summary } = gate(comparison([improvement]), config, { accepted: false });

    expect(summary.slice(0, summary.indexOf("### Performance:"))).toContain(
      [
        "ℹ️ 1 improvement(s) passed, though optimisation on measures them more than 0.5% slower, since that is within its floor:",
        "",
        "- api/regex/web-text-transformer/serial, 64 B chunks, node: 0.970x simulated, 1.010x with optimisation on, which is within its floor"
      ].join("\n")
    );
  });

  it.each<[string, number, "holds" | "within noise"]>([
    ["beyond its floor", 1.03, "holds"],
    ["within its floor, but above the threshold", 1.01, "within noise"]
  ])("fails on a simulated regression that optimisation on measures %s", (_name, ratio, outcome) => {
    const regression = simulated(1.01, { optimised: steady(ratio, outcome) });

    expect(gate(comparison([regression]), config, { accepted: false }).failed).toBe(true);
  });

  it("fails on a simulated improvement that optimisation on measures slower beyond its floor", () => {
    const reversed = simulated(0.97, { optimised: steady(1.052, "reverses") });

    expect(gate(comparison([reversed]), config, { accepted: false }).failed).toBe(true);
  });

  it.each(["holds", "within noise"] as const)("passes a simulated improvement that optimisation on leaves %s", (outcome) => {
    const improvement = simulated(0.97, { optimised: steady(0.99, outcome) });

    expect(gate(comparison([improvement]), config, { accepted: false }).failed).toBe(false);
  });

  it("fails closed on a simulated improvement whose optimised run failed", () => {
    const improvement = simulated(0.97, { optimised: { failure: "on the head: exited with status 137" } });

    expect(gate(comparison([improvement]), config, { accepted: false }).failed).toBe(true);
  });

  it("fails closed on a simulated regression whose optimised run failed, even when the PR accepts its regressions", () => {
    const regression = simulated(1.01, { optimised: { failure: "on the head: exited with status 137" } });

    expect(gate(comparison([regression]), config, { accepted: true }).failed).toBe(true);
  });

  it("fails on a simulated regression whose optimised run failed", () => {
    const regression = simulated(1.01, { optimised: { failure: "on the head: exited with status 1" } });

    expect(gate(comparison([regression]), config, { accepted: false }).failed).toBe(true);
  });

  it("fails on a simulated regression above the threshold whose run with optimisation on found no steady state, however fast that ran", () => {
    const regression = simulated(1.01, { optimised: unsteady(0.95, 0.9) });

    expect(gate(comparison([regression]), config, { accepted: false }).failed).toBe(true);
  });

  it("passes a simulated regression within the threshold whose run with optimisation on found no steady state, however slow that ran", () => {
    const regression = simulated(1.008, { optimised: unsteady(1.05, 1.1) });

    expect(gate(comparison([regression]), { ...config, simulationThreshold: 0.01 }, { accepted: false }).failed).toBe(false);
  });

  it("passes a simulated improvement whose run with optimisation on found no steady state, however slow that ran", () => {
    const improvement = simulated(0.97, { optimised: unsteady(1.05, 1.1) });

    expect(gate(comparison([improvement]), config, { accepted: false }).failed).toBe(false);
  });

  it("judges a pair with no steady state with optimisation on rather than leaving it unjudged", () => {
    const improvement = simulated(0.97, { optimised: unsteady(1.05, 1.1) });

    expect(gate(comparison([improvement]), config, { accepted: false }).unjudged).toEqual([]);
  });

  it("lists, under a note, with why, each pair it judged with optimisation off since optimisation on found no steady state", () => {
    const pairs = [simulated(0.97, { optimised: unsteady(1.05, 1.1) }), simulated(0.96, { optimised: steady(0.97, "holds"), scenario: "1 KiB chunks" })];

    const { summary } = gate(comparison(pairs), config, { accepted: false });

    expect(summary.slice(0, summary.indexOf("### Performance:"))).toContain(
      [
        "ℹ️ 1 pair(s) judged with optimisation off, which repeats far inside its floor, since with it on a side's cost didn't settle, or B/A differed between two warm-up lengths:",
        "",
        "- api/regex/web-text-transformer/serial, 64 B chunks, node: 0.970x simulated, no steady state with optimisation on (B/A moved from 1.050x to 1.100x between 1000 and 2000 runs), so judged with it off"
      ].join("\n")
    );
  });

  it("names, among its regressions, one it judged with optimisation off since optimisation on found no steady state", () => {
    const { summary } = gate(comparison([simulated(1.01, { optimised: unsteady(0.95, 0.9) })]), config, { accepted: false });

    expect(summary.slice(0, summary.indexOf("ℹ️"))).toContain(
      "- api/regex/web-text-transformer/serial, 64 B chunks, node: 1.010x simulated, no steady state with optimisation on (B/A moved from 0.950x to 0.900x between 1000 and 2000 runs), so judged with it off"
    );
  });

  it("reports, without failing, a wall clock regression beyond its threshold", () => {
    const result = gate(comparison([wallClock(1.2, "regressed")]), config, { accepted: false });

    expect(result.failed).toBe(false);
    expect(result.reported).toHaveLength(1);
  });

  it("passes an inconclusive wall clock pair that may be slower than its threshold", () => {
    const inconclusive = { ...wallClock(1.02, "inconclusive"), processRatios: [1, 1.07] };

    expect(gate(comparison([inconclusive]), config, { accepted: false }).failed).toBe(false);
  });

  it("passes, still listing the regressions, when the PR accepts them", () => {
    const result = gate(comparison([simulated(1.01)]), config, { accepted: true });

    expect(result.failed).toBe(false);
    expect(result.blocking).toHaveLength(1);
  });

  it.each(["unmeasured", "invalid"] as const)("fails closed on a Node pair it couldn't judge, %s", (reason) => {
    const result = gate(comparison([], { unpaired: [{ subject: "s", scenario: "x", reason, runtime: "node" }] }), config, { accepted: true });

    expect(result.failed).toBe(true);
  });

  it("reports, without failing, a Bun pair it couldn't judge", () => {
    expect(gate(comparison([], { unpaired: [{ subject: "s", scenario: "x", reason: "unmeasured", runtime: "bun" }] }), config, { accepted: false }).failed).toBe(false);
  });

  it("fails closed when Node was measured by wall clock instead of simulation", () => {
    const byWallClock = comparison([wallClock(1, "within noise", { runtime: "node" })], { simulation: undefined });

    expect(gate(byWallClock, config, { accepted: false }).failed).toBe(true);
  });

  it("fails closed when a runtime the change needs isn't installed", () => {
    expect(gate(comparison([], { notInstalled: ["node"] }), config, { accepted: false }).failed).toBe(true);
  });

  it("names, in its verdict, the harnesses the base ran its own copy of", () => {
    const { summary } = gate(comparison([simulated(1)], { ownCopies: ["test/benchmarks/harnesses/regex-callback.ts"] }), config, { accepted: false });

    expect(summary.slice(0, summary.indexOf("### Performance:"))).toContain(
      "⚠️ The base ran its own copy of `test/benchmarks/harnesses/regex-callback.ts`, since this checkout's don't load against it, so a change to those harnesses shows in their subjects' pairs as a change in cost."
    );
  });

  it("summarises its verdict above the bench:compare summary", () => {
    const { summary } = gate(comparison([simulated(1.01)]), config, { accepted: false });

    expect(summary.indexOf("### Performance gate")).toBeLessThan(summary.indexOf("### Performance:"));
  });
});

describe("wallClockReport", () => {
  it("lists the regressions beyond their thresholds, slowest first", () => {
    const pairs = [wallClock(1.08, "regressed"), wallClock(1.04, "regressed"), wallClock(1.08, "regressed", { shortStream: true }), wallClock(1.2, "regressed", { runtime: "deno" })];
    const report = wallClockReport(comparison(pairs), config);

    expect(report.slice(0, report.indexOf("### Performance:"))).toBe(
      [
        "### Bun and Deno, by wall clock",
        "",
        "2 regression(s) beyond 5% (10% for short streams), clear of the A/A′ band. They don't block:",
        "",
        "- api/regex/web-text-transformer/serial, 64 B chunks, deno: 1.200x (1.190x–1.210x), by wall clock",
        "- api/regex/web-text-transformer/serial, 64 B chunks, bun: 1.080x (1.070x–1.090x), by wall clock",
        "",
        ""
      ].join("\n")
    );
  });

  it("says when no regression is beyond its threshold", () => {
    expect(wallClockReport(comparison([wallClock(1.04, "regressed")]), config)).toContain("No regression beyond 5% (10% for short streams)");
  });

  it("gives the reason nothing was measured, without claiming there is no regression", () => {
    const report = wallClockReport(comparison([], { nothingMeasured: "This change only needs Node." }), config);

    expect(report).toContain("This change only needs Node.");
    expect(report).not.toContain("No regression");
  });
});

describe("sameCodeTally", () => {
  it("counts, by runtime, the false verdicts among the judged wall clock pairs, apart from the inconclusive and unpaired pairs and failed processes", () => {
    const pairs = [wallClock(1.1, "regressed"), wallClock(0.9, "improved", { runtime: "deno" }), wallClock(1, "within noise"), wallClock(1, "inconclusive")];
    const sameCode = comparison(pairs, {
      unpaired: [{ subject: "s", scenario: "x", reason: "unmeasured", runtime: "bun" }],
      failedProcesses: [{ runtime: "deno", process: 2, detail: "exited with status 1" }]
    });

    expect(sameCodeTally(sameCode, config)).toEqual({
      bun: { judged: 2, falseVerdicts: 1, inconclusive: 1, inconclusivePastThreshold: 0, unpaired: 1, failedProcesses: 0 },
      deno: { judged: 1, falseVerdicts: 1, inconclusive: 0, inconclusivePastThreshold: 0, unpaired: 0, failedProcesses: 1 }
    });
  });

  it("counts the inconclusive pairs that may be slower than their threshold", () => {
    const pastThreshold = { ...wallClock(1.02, "inconclusive"), processRatios: [0.99, 1.08] };

    expect(sameCodeTally(comparison([pastThreshold, wallClock(1.02, "inconclusive")]), config).bun).toMatchObject({ inconclusive: 2, inconclusivePastThreshold: 1 });
  });
});
