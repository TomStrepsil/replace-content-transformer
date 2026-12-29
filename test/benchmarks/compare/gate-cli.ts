/**
 * `npm run bench:gate -- <report.json> [--config <gate.json>] [--accepted] [--summary <file>]`
 *   applies the performance gate to a `bench:compare` JSON report, appends the
 *   summary to `<file>` (such as `$GITHUB_STEP_SUMMARY`) or prints it, and
 *   exits non-zero when the gate fails.
 * `npm run bench:gate -- <report.json> --report-only [--config <gate.json>] [--summary <file>]`
 *   reports Bun's and Deno's wall clock regressions beyond the thresholds the
 *   same way, without judging Node, and never fails.
 */
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { gate, wallClockReport, type GateConfig } from "./gate.ts";
import type { Comparison } from "./report.ts";

const SOURCE_GATE_CONFIG = new URL("../../../../compare/gate.json", import.meta.url);

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    accepted: { type: "boolean", default: false },
    "report-only": { type: "boolean", default: false },
    summary: { type: "string" }
  }
});
const invokedFrom = process.env.INIT_CWD ?? process.cwd();
const fromInvocation = (file: string) => path.resolve(invokedFrom, file);
const report = (text: string) => (values.summary ? appendFileSync(fromInvocation(values.summary), text) : console.log(text));

const comparison: Comparison = JSON.parse(readFileSync(fromInvocation(positionals[0]), "utf8"));
const config: GateConfig = JSON.parse(readFileSync(values.config ? fromInvocation(values.config) : SOURCE_GATE_CONFIG, "utf8"));
if (values["report-only"]) {
  report(wallClockReport(comparison, config));
} else {
  const { failed, summary } = gate(comparison, config, { accepted: values.accepted });
  report(summary);
  process.exitCode = failed ? 1 : 0;
}
