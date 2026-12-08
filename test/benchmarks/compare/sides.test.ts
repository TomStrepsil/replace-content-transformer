import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { copyDependencies, lockedVersion } from "./sides.ts";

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

describe("lockedVersion", () => {
  it.each([
    ["a version 2 or 3 lockfile", { packages: { "node_modules/x": { version: "2.1.0" } } }],
    ["a version 1 lockfile", { dependencies: { x: { version: "2.1.0" } } }]
  ])("reads the version %s resolved", (_label, lock) => {
    expect(lockedVersion(lock, "x")).toBe("2.1.0");
  });

  it("is undefined for a package the lockfile doesn't have", () => {
    expect(lockedVersion({ packages: {} }, "x")).toBeUndefined();
  });
});
