import { readingsFrom, scheduleFor, steadyState, warmUps, WINDOWS_PER_READING, type Reading } from "./steady-state.ts";

const cost = (cycles: number) => ({ instructions: cycles / 4, cycles });
const readings = (earlier: number, later: number): Reading[] => [
  { warmUp: 3200, cost: cost(earlier) },
  { warmUp: 6400, cost: cost(later) }
];

describe("scheduleFor", () => {
  it("warms a scenario that costs less a run with optimisation off up for more runs, with more runs a window, in proportion", () => {
    expect([scheduleFor(2e8), scheduleFor(4e8)]).toEqual([
      { firstWarmUp: 500, runsPerWindow: 8 },
      { firstWarmUp: 250, runsPerWindow: 4 }
    ]);
  });

  it("warms a scenario that costs much a run up for 20 runs first, with one run a window", () => {
    expect(scheduleFor(1e11)).toEqual({ firstWarmUp: 20, runsPerWindow: 1 });
  });

  it("warms a scenario that costs little a run up for 1000 runs first, with 10 runs a window", () => {
    expect(scheduleFor(1e6)).toEqual({ firstWarmUp: 1000, runsPerWindow: 10 });
  });
});

describe("warmUps", () => {
  it("reads each side after 32 and 64 times its first warm-up", () => {
    expect(warmUps({ firstWarmUp: 100, runsPerWindow: 1 })).toEqual([3200, 6400]);
  });
});

describe("readingsFrom", () => {
  const schedule = { firstWarmUp: 100, runsPerWindow: 10 };

  it("takes the window with the median cycles of each warm-up's windows, per run, so one a compile or scavenge lands in doesn't count", () => {
    const windows = [cost(1000), cost(9000), cost(1020), cost(980), cost(1010), cost(500), cost(510), cost(490), cost(505), cost(4000)];

    expect(readingsFrom(windows, schedule)).toEqual([
      { warmUp: 3200, cost: { instructions: 25.25, cycles: 101 } },
      { warmUp: 6400, cost: { instructions: 12.625, cycles: 50.5 } }
    ]);
  });

  it.each([
    ["fewer", 2 * WINDOWS_PER_READING - 1],
    ["more", 2 * WINDOWS_PER_READING + 1]
  ])(`throws when it is given %s windows than ${WINDOWS_PER_READING} for each warm-up`, (_name, count) => {
    expect(() => readingsFrom(Array.from({ length: count }, () => cost(1000)), schedule)).toThrow(
      `read ${count} window(s) back from the callgrind output, not ${2 * WINDOWS_PER_READING}`
    );
  });
});

describe("steadyState", () => {
  it("gives each side's cost at the longer warm-up when neither moved beyond 2% and B/A agrees within 1%", () => {
    expect(steadyState(readings(1000, 1019), readings(960, 975))).toEqual({ a: cost(1019), b: cost(975) });
  });

  it("has no steady state, saying why, when B/A moves by more than 1% between the two warm-ups though neither side moved beyond 2%", () => {
    const { unsteady } = steadyState(readings(1000, 1010), readings(960, 950));

    expect(unsteady).toBe("B/A moved from 0.960x to 0.941x between 3200 and 6400 runs");
  });

  it("has no steady state, naming the side and how its cost moved, when a side's cost moved by more than 2% between the two warm-ups", () => {
    const { unsteady } = steadyState(readings(1000, 1000), readings(1000, 950));

    expect(unsteady).toBe("the head's cost fell 5.0% between 3200 and 6400 runs");
  });
});
