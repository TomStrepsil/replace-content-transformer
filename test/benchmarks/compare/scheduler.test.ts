import { CYCLE, interleave, type Measure, type Pair, type Round, type ScheduleOptions } from "./scheduler.ts";

function fakeClock() {
  let time = 0;
  return { now: () => time, advance: (ns: number) => (time += ns) };
}

function pairOf(
  key: string,
  clock: ReturnType<typeof fakeClock>,
  times: { a: () => number; b: () => number; aPrime: () => number },
  calls: string[] = [],
  prior: Round[][] = []
): Pair {
  const side = (name: "a" | "b" | "aPrime"): Measure => async (sliceNs) => {
    calls.push(`${key}:${name}`);
    clock.advance(sliceNs);
    return times[name]();
  };
  return { prior, a: side("a"), b: side("b"), aPrime: side("aPrime") };
}

const steady = (ns: number) => () => ns;
const jittery = (ns: number, startHigh = true) => {
  let high = !startHigh;
  return () => {
    high = !high;
    return ns * (high ? 1.3 : 0.7);
  };
};

function options(clock: ReturnType<typeof fakeClock>, overrides: Partial<ScheduleOptions> = {}): ScheduleOptions {
  return {
    budgetNs: 1e9,
    sliceNs: 1e6,
    minRounds: 4,
    maxRounds: 50,
    floor: Math.log(1.02),
    earlyStop: true,
    now: clock.now,
    random: () => 0,
    ...overrides
  };
}

describe("interleave", () => {
  async function cycleOfRounds(): Promise<string[][]> {
    const clock = fakeClock();
    const calls: string[] = [];
    const pair = pairOf("p", clock, { a: steady(100), b: steady(100), aPrime: steady(100) }, calls);
    await interleave([pair], options(clock, { maxRounds: CYCLE.length, earlyStop: false }));
    return Array.from({ length: CYCLE.length }, (_, round) => calls.slice(round * 3, round * 3 + 3));
  }

  it("measures every side once a round", async () => {
    const rounds = await cycleOfRounds();

    expect(rounds.map((round) => round.toSorted())).toEqual(Array(CYCLE.length).fill(["p:a", "p:aPrime", "p:b"]));
  });

  it("puts each side in each position twice over a cycle", async () => {
    const rounds = await cycleOfRounds();

    for (const position of [0, 1, 2]) {
      expect(Map.groupBy(rounds, (round) => round[position]).values().map((group) => group.length).toArray()).toEqual([2, 2, 2]);
    }
  });

  it("follows each side with each other side twice over a cycle, within its rounds", async () => {
    const rounds = await cycleOfRounds();
    const transitions = rounds.flatMap(([first, second, third]) => [`${first}>${second}`, `${second}>${third}`]);

    expect(Map.groupBy(transitions, (transition) => transition).values().map((group) => group.length).toArray()).toEqual([2, 2, 2, 2, 2, 2]);
  });

  it("follows each side with itself twice over a cycle, between the rounds of a pair measured alone", async () => {
    const rounds = await cycleOfRounds();
    const boundaries = rounds.map((round, index) => `${round[2]}>${rounds[(index + 1) % rounds.length][0]}`);

    expect(boundaries.toSorted()).toEqual(["p:a>p:a", "p:a>p:a", "p:aPrime>p:aPrime", "p:aPrime>p:aPrime", "p:b>p:b", "p:b>p:b"]);
  });

  it("records each round's per-iteration times for the three sides", async () => {
    const clock = fakeClock();
    const pair = pairOf("p", clock, { a: steady(100), b: steady(150), aPrime: steady(101) });

    const [rounds] = await interleave([pair], options(clock, { maxRounds: 1, earlyStop: false }));

    expect(rounds).toEqual([{ a: 100, b: 150, aPrime: 101 }]);
  });

  it("stops measuring a pair once its verdict is clear, at the end of the first whole cycle after the minimum rounds", async () => {
    const clock = fakeClock();
    const pair = pairOf("p", clock, { a: steady(100), b: steady(150), aPrime: steady(100) });

    const [rounds] = await interleave([pair], options(clock));

    expect(rounds).toHaveLength(CYCLE.length);
  });

  it("counts earlier processes' rounds towards stopping, once it has measured the minimum rounds of its own", async () => {
    const clock = fakeClock();
    const unclear = Array.from({ length: CYCLE.length }, (_, index) => ({ a: 100, b: index % 2 ? 160 : 60, aPrime: 100 }));
    const clearer = Array.from({ length: 40 }, () => ({ a: 100, b: 150, aPrime: 100 }));
    const pairs = [unclear, clearer].map((prior) =>
      pairOf("p", clock, { a: steady(100), b: steady(150), aPrime: steady(100) }, [], [prior])
    );

    const [afterUnclear, afterClear] = await interleave(pairs, options(clock, { minRounds: 2 }));

    expect(afterClear).toHaveLength(CYCLE.length);
    expect(afterUnclear.length).toBeGreaterThan(CYCLE.length);
  });

  it("keeps measuring a pair while an earlier process's own B/A disagrees with the pooled rounds", async () => {
    const clock = fakeClock();
    const regressedBefore = Array.from({ length: 60 }, () => ({ a: 100, b: 105, aPrime: 100 }));
    const pair = pairOf("p", clock, { a: steady(100), b: steady(100), aPrime: steady(100) }, [], [regressedBefore]);

    const [rounds] = await interleave([pair], options(clock, { minRounds: CYCLE.length, maxRounds: 2 * CYCLE.length }));

    expect(rounds).toHaveLength(2 * CYCLE.length);
  });

  it("spends the time left on the pairs whose verdict isn't clear", async () => {
    const clock = fakeClock();
    const clear = pairOf("clear", clock, { a: steady(100), b: steady(150), aPrime: steady(100) });
    const noisy = pairOf("noisy", clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) });

    const [clearRounds, noisyRounds] = await interleave([clear, noisy], options(clock));

    expect(clearRounds).toHaveLength(CYCLE.length);
    expect(noisyRounds).toHaveLength(50);
  });

  it("finishes the cycle under way once the budget is spent, and starts no other", async () => {
    const clock = fakeClock();
    const pairs = ["p", "q"].map((key) =>
      pairOf(key, clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) })
    );

    const outcomes = await interleave(pairs, options(clock, { budgetNs: 15e6 }));

    expect(outcomes.map((rounds) => rounds.length).toSorted()).toEqual([0, CYCLE.length]);
  });

  it("measures a whole cycle of a pair's rounds before moving on to another pair", async () => {
    const clock = fakeClock();
    const calls: string[] = [];
    const pairs = ["p", "q"].map((key) =>
      pairOf(key, clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) }, calls)
    );

    await interleave(pairs, options(clock, { maxRounds: CYCLE.length }));

    const visits = calls.map((call) => call.split(":")[0]);
    expect(visits.slice(0, 3 * CYCLE.length)).toEqual(Array(3 * CYCLE.length).fill(visits[0]));
  });

  it("doesn't put first a pair an earlier process reported without measuring a round of", async () => {
    const clock = fakeClock();
    const earlier = Array.from({ length: CYCLE.length }, () => ({ a: 100, b: 103, aPrime: 100 }));
    const reportedEmpty = pairOf("reported empty", clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) }, [], [[]]);
    const measuredBefore = pairOf("measured before", clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) }, [], [earlier]);

    const [measuredBeforeRounds, emptyRounds] = await interleave([measuredBefore, reportedEmpty], options(clock, { budgetNs: 15e6 }));

    expect([measuredBeforeRounds.length, emptyRounds.length]).toEqual([CYCLE.length, 0]);
  });

  it("measures the pairs an earlier process measured before the others", async () => {
    const clock = fakeClock();
    const earlier = Array.from({ length: CYCLE.length }, () => ({ a: 100, b: 103, aPrime: 100 }));
    const fresh = pairOf("fresh", clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) });
    const measuredBefore = pairOf("measured before", clock, { a: jittery(100), b: jittery(103, false), aPrime: jittery(100) }, [], [earlier]);

    const [measuredBeforeRounds, freshRounds] = await interleave([measuredBefore, fresh], options(clock, { budgetNs: 15e6 }));

    expect([measuredBeforeRounds.length, freshRounds.length]).toEqual([CYCLE.length, 0]);
  });

  it("measures each pair the maximum rounds without early stopping", async () => {
    const clock = fakeClock();
    const pair = pairOf("p", clock, { a: steady(100), b: steady(150), aPrime: steady(100) });

    const [rounds] = await interleave([pair], options(clock, { maxRounds: 7, earlyStop: false }));

    expect(rounds).toHaveLength(7);
  });
});
