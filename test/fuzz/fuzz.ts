/**
 * Property-based split fuzzing: the budget, and `fuzz()`, which registers a
 * property and replays its findings. See `README.md` here.
 */
import { expect, inject, it as vitestIt } from "vitest";
import { fc, it } from "@fast-check/vitest";
import { findingsOf, outcomeOf, recordingPlugin, type Outcome } from "./findings.ts";
import env from "../vitest.env.js";

declare module "vitest" {
  export interface ProvidedContext {
    fuzz: boolean;
  }
}

const QUICK_RUNS = 1000;
const FUZZ_RUNS = 100_000;
const FIXED_SEED = 27;
const RANDOM_SEED = "random";
const RUN_COUNT = /^[1-9]\d*$/;
const SEED = /^-?\d+$/;
const REPLAY_PASSED: Outcome = { error: "none: the replay passed" };

function integerFrom(name: string, value: string, form: RegExp): number {
  if (!form.test(value)) throw new Error(`${name} must match ${form}, not ${JSON.stringify(value)}`);
  return Number(value);
}

/**
 * fast-check parameters for one property. `npm run test:fuzz` runs Vitest in
 * the `fuzz` mode, for a large budget from a random seed. `FUZZ_RUNS` and
 * `FUZZ_SEED` (an integer, or `random`) override either mode's budget, and
 * `FUZZ_PATH` replays the property named by `FUZZ_PROPERTY`.
 */
function fuzzParameters(property: string): Pick<fc.Parameters, "numRuns" | "seed" | "path"> {
  const [runs, seed, path, replayed] = ["FUZZ_RUNS", "FUZZ_SEED", "FUZZ_PATH", "FUZZ_PROPERTY"].map(env.get);
  if (path && !replayed) throw new Error("FUZZ_PATH replays one property: name it with FUZZ_PROPERTY");
  const fuzzing = inject("fuzz");
  const chosenSeed = seed || (fuzzing ? RANDOM_SEED : String(FIXED_SEED));
  return {
    numRuns: runs ? integerFrom("FUZZ_RUNS", runs, RUN_COUNT) : fuzzing ? FUZZ_RUNS : QUICK_RUNS,
    ...(chosenSeed === RANDOM_SEED ? {} : { seed: integerFrom("FUZZ_SEED", chosenSeed, SEED) }),
    ...(path && property === replayed ? { path } : {})
  };
}

/**
 * A property named `property`, checked by `check` over `arbitraries`, and a
 * replay of each of its findings. `check` throws, or rejects, when it fails.
 * `gaps` names the inputs of each gap the design accepts: the property skips
 * them, and each `inherent` finding names the gap it falls in.
 */
function fuzz<Ts extends unknown[]>(
  property: string,
  title: string,
  arbitraries: { [K in keyof Ts]: fc.Arbitrary<Ts[K]> },
  check: (...values: Ts) => void | Promise<void>,
  gaps: Record<string, (...values: Ts) => boolean> = {}
): void {
  const replayed = env.get("FUZZ_PROPERTY");
  const anotherReplayed = Boolean(replayed) && replayed !== property;
  const findingIt = anotherReplayed ? vitestIt.skip : vitestIt;
  const named = `${property}: ${title}`;
  const parameters = { ...fuzzParameters(property), plugins: [recordingPlugin(property, inject("fuzz")) as never] };
  (anotherReplayed ? it.skip : it).prop(arbitraries as never, parameters)(named, (...values: unknown[]) => {
    fc.pre(!Object.values(gaps).some((inGap) => inGap(...(values as Ts))));
    return check(...(values as Ts));
  });
  for (const { file, finding } of findingsOf(property)) {
    const counterexample = finding.counterexample as Ts;
    const replay = async () => check(...counterexample);
    if (finding.status === "open") {
      findingIt.fails(`${property}: open finding ${file}`, replay);
    } else {
      findingIt(`${property}: inherent finding ${file}`, async () => {
        expect(finding.why, "an inherent finding has to say why the gap is accepted").toBeTypeOf("string");
        expect(
          finding.gap !== undefined && Object.hasOwn(gaps, finding.gap) && gaps[finding.gap](...counterexample),
          "an inherent finding has to fall in the gap it names, so the property skips it"
        ).toBe(true);
        const outcome = await replay().then(() => REPLAY_PASSED, outcomeOf);
        expect(outcome, "the inherent gap still fails as recorded").toEqual({ error: finding.error, actual: finding.actual });
      });
    }
  }
}

export { fuzz };
