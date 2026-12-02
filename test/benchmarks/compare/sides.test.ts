import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copyDependencies } from "./sides.ts";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

describe("copyDependencies", () => {
  let into: string;
  beforeEach(() => {
    into = mkdtempSync(path.join(os.tmpdir(), "bench-compare-dependencies-"));
  });
  afterEach(() => {
    rmSync(into, { recursive: true, force: true });
  });

  it("copies the package's peer dependencies, which it needs at runtime", () => {
    copyDependencies(repoRoot, into);

    expect(existsSync(path.join(into, "node_modules/regex-partial-match/package.json"))).toBe(true);
  });
});
