/**
 * `npm run bench:gate -- <report.json> [--config <gate.json>] [--accepted] [--summary <file>]`
 *   applies the performance gate to a `bench:compare` JSON report, appends the
 *   summary to `<file>` (such as `$GITHUB_STEP_SUMMARY`) or prints it, and
 *   exits non-zero when the gate fails.
 * `npm run bench:gate -- <report.json> --report-only [--config <gate.json>] [--summary <file>]`
 *   reports Bun's and Deno's wall clock regressions beyond the thresholds the
 *   same way, without judging Node, and never fails.
 * `npm run bench:gate -- <report.json> --same-code <record.json> [--config <gate.json>] [--summary <file>]`
 *   counts the false verdicts, inconclusive pairs (and those possibly past
 *   the thresholds), unpaired pairs and failed processes of a comparison of
 *   the base against itself, and records them.
 * `npm run bench:gate -- --tally <directory>...`
 *   totals the recorded same-code runs, to show how noisy wall clock is.
 */
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { describeSameCodeTally, gate, sameCodeTally, wallClockReport, type GateConfig, type SameCodeTally } from "./gate.ts";
import type { Comparison } from "./report.ts";

const SOURCE_GATE_CONFIG = new URL("../../../../compare/gate.json", import.meta.url);
const SAME_CODE_RECORD = ".same-code.json";

interface SameCodeRecord {
  date: string;
  sha: string;
  tally: ReturnType<typeof sameCodeTally>;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    accepted: { type: "boolean", default: false },
    "report-only": { type: "boolean", default: false },
    summary: { type: "string" },
    "same-code": { type: "string" },
    tally: { type: "boolean", default: false }
  }
});
const invokedFrom = process.env.INIT_CWD ?? process.cwd();
const fromInvocation = (file: string) => path.resolve(invokedFrom, file);
const report = (text: string) => (values.summary ? appendFileSync(fromInvocation(values.summary), text) : console.log(text));

const sum = (x: SameCodeTally, y: SameCodeTally): SameCodeTally => ({
  judged: x.judged + y.judged,
  falseVerdicts: x.falseVerdicts + y.falseVerdicts,
  inconclusive: x.inconclusive + y.inconclusive,
  inconclusivePastThreshold: x.inconclusivePastThreshold + y.inconclusivePastThreshold,
  unpaired: x.unpaired + y.unpaired,
  failedProcesses: x.failedProcesses + y.failedProcesses
});

function recordsIn(directory: string): SameCodeRecord[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(SAME_CODE_RECORD))
    .map((file) => JSON.parse(readFileSync(path.join(directory, file), "utf8")));
}

if (values.tally) {
  const records = positionals.map(fromInvocation).flatMap(recordsIn);
  const days = new Set(records.map(({ date }) => date.slice(0, 10)));
  const totals = new Map<string, SameCodeTally>();
  for (const { tally } of records) {
    for (const [runtime, counts] of Object.entries(tally)) {
      const total = totals.get(runtime);
      totals.set(runtime, total ? sum(total, counts) : counts);
    }
  }
  console.log(`${records.length} same-code run(s), on ${days.size} day(s).`);
  for (const [runtime, total] of totals) console.log(describeSameCodeTally(runtime, total));
} else {
  const comparison: Comparison = JSON.parse(readFileSync(fromInvocation(positionals[0]), "utf8"));
  const config: GateConfig = JSON.parse(readFileSync(values.config ? fromInvocation(values.config) : SOURCE_GATE_CONFIG, "utf8"));
  if (values["same-code"]) {
    const tally = sameCodeTally(comparison, config);
    const record: SameCodeRecord = { date: new Date().toISOString(), sha: comparison.base.sha, tally };
    writeFileSync(fromInvocation(values["same-code"].endsWith(SAME_CODE_RECORD) ? values["same-code"] : `${values["same-code"]}${SAME_CODE_RECORD}`), JSON.stringify(record, null, 2));
    const lines = Object.entries(tally).map(([runtime, counts]) => `- ${describeSameCodeTally(runtime, counts)}`);
    report(`### Performance gate: the base against itself\n\n${lines.length > 0 ? lines.join("\n") : "No pair was measured by wall clock."}\n`);
  } else if (values["report-only"]) {
    report(wallClockReport(comparison, config));
  } else {
    const { failed, summary } = gate(comparison, config, { accepted: values.accepted });
    report(summary);
    process.exitCode = failed ? 1 : 0;
  }
}
