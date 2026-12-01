import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fc } from "@fast-check/vitest";

/**
 * How a check failed: the first line of its error, and the value an assertion
 * received, so that a different wrong answer is a different outcome.
 */
export interface Outcome {
  error: string;
  actual?: unknown;
}

/**
 * A failure `npm run test:fuzz` found, kept in `test/fuzz/findings/` only
 * while it still fails. `npm test` replays it: an `open` finding as an
 * expected failure, so the fix shows up as an unexpected pass, and an
 * `inherent` one, a gap the design accepts, pinned to its recorded outcome,
 * carrying a `why` and the name of the `gap` the property skips it by. See
 * "Findings" in `README.md` here.
 */
export interface Finding extends Outcome {
  property: string;
  status: "open" | "inherent";
  found: string;
  counterexample: unknown[];
  seed: number;
  path: string;
  why?: string;
  gap?: string;
}

const FINDINGS = new URL("./findings/", import.meta.url);
const REGEXP_KEY = "$regexp";

const encode = (_key: string, value: unknown) =>
  value instanceof RegExp ? { [REGEXP_KEY]: [value.source, value.flags] } : value;
const decode = (_key: string, value: unknown) =>
  value !== null && typeof value === "object" && REGEXP_KEY in value
    ? new RegExp(...((value as Record<string, [string, string]>)[REGEXP_KEY]))
    : value;

const asRecorded = (value: unknown) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value, encode), decode));

export function outcomeOf(error: unknown): Outcome {
  const message = error instanceof Error ? error.message : String(error);
  const actual = error instanceof Error && "actual" in error ? asRecorded(error.actual) : undefined;
  return { error: message.split("\n")[0], ...(actual === undefined ? {} : { actual }) };
}

export function findingsOf(property: string): { file: string; finding: Finding }[] {
  if (!existsSync(FINDINGS)) return [];
  return readdirSync(FINDINGS)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => ({ file, finding: JSON.parse(readFileSync(new URL(file, FINDINGS), "utf8"), decode) as Finding }))
    .filter(({ finding }) => finding.property === property);
}

/**
 * Records a failure of `property` as an `open` finding, when `recording`,
 * unless `property` already has one: each random seed shrinks the same
 * failure to a different counterexample, so another is recorded only once
 * the first is fixed.
 */
export function recordingPlugin(property: string, recording: boolean): fc.Plugin<unknown[]> {
  return () => ({
    onAllRunsComplete(details: fc.RunDetails<unknown[]>) {
      if (!details.failed || !recording || details.counterexample === null) return;
      if (findingsOf(property).some(({ finding }) => finding.status === "open")) return;
      const { counterexample } = details;
      const id = createHash("sha256")
        .update(property + JSON.stringify(counterexample, encode))
        .digest("hex")
        .slice(0, 12);
      const finding: Finding = {
        property,
        status: "open",
        found: new Date().toISOString().slice(0, 10),
        counterexample,
        ...outcomeOf(details.errorInstance),
        seed: details.seed,
        path: details.counterexamplePath
      };
      mkdirSync(FINDINGS, { recursive: true });
      writeFileSync(
        new URL(`${property.replaceAll("/", "-")}-${id}.json`, FINDINGS),
        JSON.stringify(finding, encode, 2) + "\n"
      );
    }
  });
}
