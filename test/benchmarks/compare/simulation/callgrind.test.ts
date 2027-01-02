import { measuredCost, partCosts } from "./callgrind.ts";

const LABEL = "bench-compare-measured-run";

const EVENTS = "Ir Dr Dw I1mr D1mr D1mw ILmr DLmr DLmw sysCount sysTime sysCpuTime Ct Cl";

/** Excerpts of what valgrind-codspeed's callgrind writes for one simulated run, with most cost lines left out and the totals as written. */
const header = ["# callgrind format", "version: 1", "creator: callgrind-3.26.0.codspeed14", "pid: 7", "cmd:  node --no-opt worker.js unoptimised"];
const part = (number: number, trigger: string, totals: string, events = EVENTS, { positions = "line", body = [] as string[] } = {}) => [
  `part: ${number}`,
  "",
  "desc: I1 cache: 32768 B, 64 B, 8-way associative",
  "desc: Timerange: Basic block 0 - 22983",
  `desc: Trigger: ${trigger}`,
  "",
  `positions: ${positions}`,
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
  ...body,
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

  describe("glibc's allocator", () => {
    const allocating = [
      "fn=operator new(unsigned long)",
      "0 9 2 1",
      "cfn=malloc",
      "calls=3 0 ",
      "0 600 100 50 0 0 0 0 0 0 0 0 0 4000 5000",
      "fn=realloc",
      "0 200 40 20 0 0 0 0 0 0 0 0 0 1300 1600",
      "cfn=malloc",
      "calls=1 0 ",
      "0 400 60 30 0 0 0 0 0 0 0 0 0 2700 3400",
      "fn=v8::internal::Heap::Allocate()",
      "0 50 10 5",
      "cfn=free",
      "calls=1 0 ",
      "0 80 20 10 0 0 0 0 0 0 0 0 0 500 700"
    ];
    const withAllocator = (options: { positions?: string; body?: string[] } = {}) => part(1, `Client Request: ${LABEL}`, MEASURED_TOTALS, EVENTS, { body: allocating, ...options });

    it("takes each call into it from outside it out of the totals, with everything the call did", () => {
      expect(measuredCost(outputOf(withAllocator(), termination), LABEL)).toEqual({ instructions: 89098 - 600 - 80, cycles: 20896997 - 4000 - 500 });
    });

    it("doesn't take out again a call one of its entry points makes to another, already in the cost of the call into the first", () => {
      const withoutInnerCall = allocating.filter((line, index) => index < 7 || index > 9);

      expect(measuredCost(outputOf(withAllocator({ body: withoutInnerCall }), termination), LABEL)).toEqual(measuredCost(outputOf(withAllocator(), termination), LABEL));
    });

    it("doesn't take out again a call into an entry point from a function an entry point reaches, already in the cost of the call into the first", () => {
      const aligned = [
        "fn=v8::internal::AlignedAllocWithRetry()",
        "0 50 10 5",
        "cfn=posix_memalign",
        "calls=1 0 ",
        "0 700 100 50 0 0 0 0 0 0 0 0 0 4000 5000",
        "fn=posix_memalign",
        "0 20 4 2",
        "cfn=_mid_memalign.isra.0",
        "calls=1 0 ",
        "0 680 96 48 0 0 0 0 0 0 0 0 0 3900 4900",
        "fn=_mid_memalign.isra.0",
        "0 80 16 8",
        "cfn=malloc",
        "calls=1 0 ",
        "0 600 80 40 0 0 0 0 0 0 0 0 0 3500 4400"
      ];

      expect(measuredCost(outputOf(withAllocator({ body: aligned }), termination), LABEL)).toEqual({ instructions: 89098 - 700, cycles: 20896997 - 4000 });
    });

    it("leaves in calls into glibc's other functions, whether the allocator's own or not", () => {
      const others = [
        "fn=v8::internal::Heap::Allocate()",
        "0 50 10 5",
        "cfn=_int_malloc",
        "calls=1 0 ",
        "0 400 60 30 0 0 0 0 0 0 0 0 0 2700 3400",
        "fn=__printf_fp_buffer_1.isra.0",
        "0 50 10 5",
        "cfn=__libc_alloca_cutoff",
        "calls=1 0 ",
        "0 10 2 1 0 0 0 0 0 0 0 0 0 40 50"
      ];

      expect(measuredCost(outputOf(withAllocator({ body: others }), termination), LABEL)).toEqual({ instructions: 89098, cycles: 20896997 });
    });

    it("takes out a call into an entry point that callgrind names with its symbol version", () => {
      const versioned = allocating.map((line) => line.replace("cfn=free", "cfn=free@@GLIBC_2.17"));

      expect(measuredCost(outputOf(withAllocator({ body: versioned }), termination), LABEL)).toEqual({ instructions: 89098 - 600 - 80, cycles: 20896997 - 4000 - 500 });
    });

    it("reads each call's cost after as many positions as the part's positions line names", () => {
      const twoPositions = allocating.map((line) => (line.startsWith("0 ") ? `0x10 ${line}` : line));

      expect(measuredCost(outputOf(withAllocator({ positions: "instr line", body: twoPositions }), termination), LABEL)).toEqual({ instructions: 89098 - 600 - 80, cycles: 20896997 - 4000 - 500 });
    });

    it("takes out only the calls in the part the named request dumped", () => {
      const other = part(1, "Client Request: another-run", "1 2 3 4 5 6 7 8 9 10 11 12 13 14", EVENTS, { body: allocating });

      expect(measuredCost(outputOf(other, measured, termination), LABEL)).toEqual({ instructions: 89098, cycles: 20896997 });
    });
  });

  it("throws when no part was dumped by that name", () => {
    expect(() => measuredCost(outputOf(termination), LABEL)).toThrow(`no part dumped by ${LABEL}`);
  });

  it("throws when the output doesn't count estimated cycles, as without --cycle-estimation", () => {
    const withoutCycles = part(1, `Client Request: ${LABEL}`, "89098 24656 4806", "Ir Dr Dw");

    expect(() => measuredCost(outputOf(withoutCycles), LABEL)).toThrow("no Ct event");
  });
});

describe("partCosts", () => {
  it("reads the cost of every part the named request dumped, in order, skipping the others between them", () => {
    const later = part(3, `Client Request: ${LABEL}`, "5000 1 1 1 1 1 1 1 1 0 0 0 4000000");
    const between = part(2, "Client Request: between-windows", "1 2 3 4 5 6 7 8 9 10 11 12 13 14");

    expect(partCosts(outputOf(measured, between, later, termination), LABEL)).toEqual([
      { instructions: 89098, cycles: 20896997 },
      { instructions: 5000, cycles: 4000000 }
    ]);
  });
});
