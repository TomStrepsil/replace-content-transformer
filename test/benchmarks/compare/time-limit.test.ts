import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { currentRuntime, type RuntimeName } from "./runtime.ts";
import { withinTimeLimit } from "./time-limit.ts";

const FIXTURE = fileURLToPath(new URL("./time-limit-fixture.ts", import.meta.url));
const RUN_ARGS: Record<RuntimeName, string[]> = { node: [], bun: ["run"], deno: ["run", "--allow-read", "--allow-env"] };

function runFixture(kind: "pending" | "settled", limitMs: number) {
  const { status, stdout } = spawnSync(process.execPath, [...RUN_ARGS[currentRuntime()], FIXTURE, kind, String(limitMs)], { encoding: "utf8" });
  return { status, stdout: stdout.trim() };
}

describe("withinTimeLimit", () => {
  it("settles as the work does, within the limit", async () => {
    await expect(withinTimeLimit(Promise.resolve("done"), 1000)).resolves.toBe("done");
    await expect(withinTimeLimit(Promise.reject(new Error("wrong output")), 1000)).rejects.toThrow("wrong output");
  });

  it("rejects once the limit passes, saying how long it waited", async () => {
    await expect(withinTimeLimit(new Promise(() => {}), 50)).rejects.toThrow("didn't finish within 0.05 s");
  });

  it("reports work that is never settled, in a process with nothing else to wait for, rather than letting it end", () => {
    expect(runFixture("pending", 50)).toEqual({ status: 0, stdout: "didn't finish within 0.05 s" });
  });

  it("doesn't keep the process waiting once the work settles", () => {
    const started = Date.now();

    expect(runFixture("settled", 60_000)).toEqual({ status: 0, stdout: "settled" });
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});
