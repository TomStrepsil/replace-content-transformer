import {
  geometricMean,
  interactionBeyondNoise,
  judge,
  meanInterval,
  noiseBand,
  verdict,
  withinNoiseBand,
  type Interval
} from "./statistics.ts";

const floor = Math.log(1.02);
const interval = (low: number, high: number): Interval => ({ estimate: (low + high) / 2, low, high, n: 10 });

describe("meanInterval", () => {
  it("has no width when every value is the same", () => {
    expect(meanInterval([0.5, 0.5, 0.5])).toEqual({ estimate: 0.5, low: 0.5, high: 0.5, n: 3 });
  });

  it("is the mean plus or minus a 95% Student's t interval", () => {
    const { estimate, low, high } = meanInterval([1, 2, 3]);

    expect(estimate).toBe(2);
    expect(high - estimate).toBeCloseTo(4.303 / Math.sqrt(3), 3);
    expect(estimate - low).toBeCloseTo(4.303 / Math.sqrt(3), 3);
  });

  it("keeps to Student's t, not the normal distribution, beyond 30 degrees of freedom", () => {
    const values = Array.from({ length: 48 }, (_, index) => index % 2);
    const { estimate, high } = meanInterval(values);
    const standardError = Math.sqrt(values.reduce((sum, value) => sum + (value - estimate) ** 2, 0) / 47 / 48);

    expect((high - estimate) / standardError).toBeCloseTo(2.0117, 3);
  });

  it("is unbounded with fewer than two values", () => {
    expect(meanInterval([1])).toEqual({ estimate: 1, low: -Infinity, high: Infinity, n: 1 });
  });
});

describe("noiseBand", () => {
  it("is the noise floor either side of no difference, when A against A′ falls inside it", () => {
    expect(noiseBand(interval(-0.001, 0.002), floor)).toEqual({ low: -floor, high: floor });
  });

  it("widens to cover A against A′, where that reaches past the floor", () => {
    expect(noiseBand(interval(-0.05, 0.01), floor)).toEqual({ low: -0.05, high: floor });
  });
});

describe("withinNoiseBand", () => {
  it("is the noise floor either side of no difference, when A against A′'s estimate falls inside it", () => {
    expect(withinNoiseBand(interval(-0.04, 0.05), floor)).toEqual({ low: -floor, high: floor });
  });

  it("widens to A against A′'s estimate, not its interval, where the estimate reaches past the floor", () => {
    expect(withinNoiseBand(interval(-0.15, 0.25), floor)).toEqual({ low: -floor, high: 0.05 });
  });
});

describe("verdict", () => {
  const quiet = interval(-0.001, 0.001);

  it.each<[string, Interval, string]>([
    ["regressed", interval(0.05, 0.08), "B/A wholly above the band"],
    ["improved", interval(-0.08, -0.05), "B/A wholly below the band"],
    ["within noise", interval(-0.01, 0.01), "B/A wholly inside the noise floor"],
    ["inconclusive", interval(0.01, 0.05), "B/A straddling the band's upper edge"],
    ["inconclusive", interval(-0.2, 0.2), "B/A wider than the band"]
  ])("is %s for %s", (expected, ba) => {
    expect(verdict(ba, quiet, floor)).toBe(expected);
  });

  it("isn't regressed when A against A′ reaches as far as B/A does", () => {
    expect(verdict(interval(0.05, 0.08), interval(-0.01, 0.06), floor)).toBe("inconclusive");
  });

  it("is within noise when B/A lies inside the floor widened to A against A′'s estimate, where that reaches past the floor", () => {
    expect(verdict(interval(0.025, 0.03), interval(0.028, 0.032), floor)).toBe("within noise");
  });

  it("isn't within noise when B/A lies inside a noisy A against A′'s interval but past its estimate", () => {
    expect(verdict(interval(0, 0.2), interval(-0.15, 0.25), floor)).toBe("inconclusive");
  });

  it.each<[string, Interval, Interval]>([
    ["B/A", { estimate: 0, low: -Infinity, high: Infinity, n: 1 }, quiet],
    ["A against A′", interval(-0.01, 0.01), { estimate: 0, low: -Infinity, high: Infinity, n: 1 }]
  ])("is inconclusive when %s has fewer than two rounds", (_name, ba, aa) => {
    expect(verdict(ba, aa, floor)).toBe("inconclusive");
  });
});

describe("judge", () => {
  const roundsAt = (count: number, bOverA: number) => Array.from({ length: count }, () => ({ a: 100, b: 100 * bOverA, aPrime: 100 }));

  it("keeps the pooled verdict when every process's own B/A agrees with it", () => {
    expect(judge([roundsAt(6, 1.1), roundsAt(6, 1.1)], floor, 6, 1)).toMatchObject({ verdict: "regressed", disagreement: false });
  });

  it("is inconclusive when a process's own B/A lies inside the band that the pooled rounds clear", () => {
    expect(judge([roundsAt(60, 1.05), roundsAt(6, 1)], floor, 6, 1)).toMatchObject({ verdict: "inconclusive", disagreement: true });
  });

  it("is inconclusive when a process's own B/A lies outside the band that the pooled rounds fall within", () => {
    expect(judge([roundsAt(60, 1), roundsAt(6, 1.04)], floor, 6, 1)).toMatchObject({ verdict: "inconclusive", disagreement: true });
  });

  it("leaves out a process with less than a whole cycle of rounds", () => {
    const judgement = judge([roundsAt(60, 1.05), roundsAt(3, 1)], floor, 6, 1);

    expect(judgement.verdict).toBe("regressed");
    expect(judgement.processes).toHaveLength(1);
  });

  it("leaves out the rounds after a process's last whole cycle", () => {
    const rounds = [...roundsAt(6, 1.05), ...roundsAt(3, 1)];

    expect(judge([rounds], floor, 6, 1).ba.n).toBe(6);
  });

  it("is inconclusive when fewer processes than needed measured a whole cycle, however far apart B and A are", () => {
    expect(judge([roundsAt(60, 1.3), roundsAt(3, 1.3)], floor, 6, 2).verdict).toBe("inconclusive");
  });

  it("is inconclusive when no process has measured a whole cycle, however far apart B and A are", () => {
    expect(judge([roundsAt(2, 1.3), roundsAt(2, 1.3)], floor, 6, 1).verdict).toBe("inconclusive");
  });
});

describe("interactionBeyondNoise", () => {
  it("is false when A against A′ includes the noise floor", () => {
    expect(interactionBeyondNoise(interval(0.01, 0.03), floor)).toBe(false);
  });

  it("is true when A against A′ lies wholly outside the noise floor", () => {
    expect(interactionBeyondNoise(interval(0.03, 0.05), floor)).toBe(true);
  });
});

describe("geometricMean", () => {
  it("is the nth root of the product", () => {
    expect(geometricMean([2, 8])).toBeCloseTo(4);
  });
});
