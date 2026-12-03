import { measuredCost } from "./callgrind.ts";

const LABEL = "bench-compare-measured-run";

const EVENTS = "Ir Dr Dw I1mr D1mr D1mw ILmr DLmr DLmw sysCount sysTime sysCpuTime Ct Cl";

/** Excerpts of what valgrind-codspeed's callgrind writes for one simulated run, with most cost lines left out and the totals as written. */
const header = ["# callgrind format", "version: 1", "creator: callgrind-3.26.0.codspeed14", "pid: 7", "cmd:  node --no-opt worker.js unoptimised"];
const part = (number: number, trigger: string, totals: string, events = EVENTS) => [
  `part: ${number}`,
  "",
  "desc: I1 cache: 32768 B, 64 B, 8-way associative",
  "desc: Timerange: Basic block 0 - 22983",
  `desc: Trigger: ${trigger}`,
  "",
  "positions: line",
  "event: sysTime : sysTime (elapsed ns)",
  "event: sysCpuTime : sysCpuTime (system cpu ns)",
  `events: ${events}`,
  "summary: 0",
  "",
  "ob=/usr/local/bin/node",
  "fl=???",
  "fn=Builtins_CallApiCallbackGeneric",
  "0 22 8 3 2 2 1 2 2 1 0 0 0 3872 6692",
  "cfn=callgrind_stop_instrumentation",
  "calls=1 0 ",
  "0 21 2 9 2 0 0 2",
  "",
  `totals: ${totals}`,
  ""
];
const MEASURED_TOTALS = "89098 24656 4806 371 229 27 370 229 27 0 0 0 20896997 29323296";
const outputOf = (...parts: string[][]) => [...header, ...parts.flat()].join("\n");
const measured = part(1, `Client Request: ${LABEL}`, MEASURED_TOTALS);
const termination = part(2, "Program termination", "0");
const output = outputOf(measured, termination);

describe("measuredCost", () => {
  it("reads the instructions (Ir) and CodSpeed's estimated cycles (Ct) from the totals of the part the named request dumped, not its summary", () => {
    expect(measuredCost(output, LABEL)).toEqual({ instructions: 89098, cycles: 20896997 });
  });

  it("ignores the parts other requests dumped, before or after it", () => {
    const other = part(1, "Client Request: another-run", "1 2 3 4 5 6 7 8 9 10 11 12 13 14");

    expect(measuredCost(outputOf(other, measured, termination), LABEL)).toEqual({ instructions: 89098, cycles: 20896997 });
  });

  it("matches the label whole, not a request whose name it begins", () => {
    expect(() => measuredCost(outputOf(part(1, `Client Request: ${LABEL}-2`, MEASURED_TOTALS)), LABEL)).toThrow(`no part dumped by ${LABEL}`);
  });

  it("finds each event by its name in the part's events line, whatever the order", () => {
    const reordered = part(1, `Client Request: ${LABEL}`, "20896997 24656 89098", "Ct Dr Ir");

    expect(measuredCost(outputOf(reordered), LABEL)).toEqual({ instructions: 89098, cycles: 20896997 });
  });

  it("counts an event the totals leave out at their end as zero, as callgrind leaves out trailing zeros", () => {
    const trailingZeros = part(1, `Client Request: ${LABEL}`, "89098 24656 4806 371 229 27 370 229 27");

    expect(measuredCost(outputOf(trailingZeros), LABEL)).toEqual({ instructions: 89098, cycles: 0 });
  });

  it("throws when no part was dumped by that name", () => {
    expect(() => measuredCost(outputOf(termination), LABEL)).toThrow(`no part dumped by ${LABEL}`);
  });

  it("throws when the output doesn't count estimated cycles, as without --cycle-estimation", () => {
    const withoutCycles = part(1, `Client Request: ${LABEL}`, "89098 24656 4806", "Ir Dr Dw");

    expect(() => measuredCost(outputOf(withoutCycles), LABEL)).toThrow("no Ct event");
  });
});
