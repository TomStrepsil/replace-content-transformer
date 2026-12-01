import { splitBase } from "./base-argument.ts";

describe("splitBase", () => {
  it("defaults to origin/main and passes every argument to Stryker", () => {
    expect(splitBase(["--dryRunOnly"])).toEqual({ base: "origin/main", strykerArgs: ["--dryRunOnly"] });
  });

  it("takes the ref after --base, leaving the other arguments in order", () => {
    expect(splitBase(["--concurrency", "2", "--base", "upstream/main", "--dryRunOnly"])).toEqual({
      base: "upstream/main",
      strykerArgs: ["--concurrency", "2", "--dryRunOnly"]
    });
  });

  it("takes the ref from --base=<ref>, leaving the other arguments in order", () => {
    expect(splitBase(["--concurrency", "2", "--base=upstream/main", "--dryRunOnly"])).toEqual({
      base: "upstream/main",
      strykerArgs: ["--concurrency", "2", "--dryRunOnly"]
    });
  });

  it("keeps an = inside the ref", () => {
    expect(splitBase(["--base=a=b"]).base).toBe("a=b");
  });

  it.each([
    ["--base at the end", ["--base"]],
    ["--base followed by an option", ["--base", "--dryRunOnly"]],
    ["an empty --base=", ["--base="]],
    ["--base= followed by an option", ["--base=--dryRunOnly"]]
  ])("throws for %s", (_label, args) => {
    expect(() => splitBase(args)).toThrow("--base needs a git ref");
  });
});
