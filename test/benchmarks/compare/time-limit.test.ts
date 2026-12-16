import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withinTimeLimit } from "./time-limit.ts";

describe("withinTimeLimit", () => {
  it("settles as the work does, within the limit", async () => {
    await expect(withinTimeLimit(Promise.resolve("done"), 1000)).resolves.toBe("done");
    await expect(withinTimeLimit(Promise.reject(new Error("wrong output")), 1000)).rejects.toThrow("wrong output");
  });

  it("rejects once the limit passes, saying how long it waited", async () => {
    await expect(withinTimeLimit(new Promise(() => {}), 50)).rejects.toThrow("didn't finish within 0.05 s");
  });

  it("reports work that is never settled, in a process with nothing else to wait for, rather than letting it end", () => {
    const module = fileURLToPath(new URL("./time-limit.ts", import.meta.url));
    const script = `import { withinTimeLimit } from ${JSON.stringify(module)};
try { await withinTimeLimit(new Promise(() => {}), 50); } catch (error) { console.log(error.message); }`;

    const { status, stdout } = spawnSync(process.execPath, ["--input-type=module", "--eval", script], { encoding: "utf8" });

    expect({ status, stdout: stdout.trim() }).toEqual({ status: 0, stdout: "didn't finish within 0.05 s" });
  });

  it("doesn't keep the process waiting once the work settles", () => {
    const module = fileURLToPath(new URL("./time-limit.ts", import.meta.url));
    const script = `import { withinTimeLimit } from ${JSON.stringify(module)};
await withinTimeLimit(Promise.resolve(), 60_000);`;
    const started = Date.now();

    const { status } = spawnSync(process.execPath, ["--input-type=module", "--eval", script]);

    expect(status).toBe(0);
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});
