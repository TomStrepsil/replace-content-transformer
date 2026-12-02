import { measuredCost } from "./callgrind.ts";

const output = [
  "version: 1",
  "part: 1",
  "desc: Trigger: Client Request: warm-up",
  "events: Ir Dr Ct",
  "summary: 0",
  "totals: 5 6 7",
  "part: 2",
  "desc: Trigger: Client Request: measured",
  "events: Ir Dr Ct",
  "summary: 0",
  "fn=(1) main",
  "16 10 2 300",
  "totals: 712358 184940 151272077",
  "part: 3",
  "desc: Trigger: Program termination",
  "events: Ir Dr Ct",
  "totals: 0 0 0"
].join("\n");

describe("measuredCost", () => {
  it("reads instructions and estimated cycles from the part the named request dumped, by the order of its events", () => {
    expect(measuredCost(output, "measured")).toEqual({ instructions: 712358, cycles: 151272077 });
  });

  it("throws when no part was dumped by that name", () => {
    expect(() => measuredCost(output, "missing")).toThrow("no part dumped by missing");
  });

  it("throws when the output doesn't count estimated cycles", () => {
    expect(() => measuredCost(output.replaceAll("Ir Dr Ct", "Ir Dr Dw"), "measured")).toThrow("no Ct event");
  });
});
