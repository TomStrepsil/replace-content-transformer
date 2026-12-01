import { filesToMutate, unselectableFiles } from "./files-to-mutate.ts";

describe("filesToMutate", () => {
  it("keeps TypeScript source under src/", () => {
    expect(filesToMutate(["src/engines/serial-transform-engine.ts", "src/byte-order-mark.ts"])).toEqual([
      "src/engines/serial-transform-engine.ts",
      "src/byte-order-mark.ts"
    ]);
  });

  it.each([
    ["a test", "src/engines/serial-transform-engine.test.ts"],
    ["a property test", "src/search-strategies/regex/search-strategy.property.test.ts"],
    ["a declaration", "src/types.d.ts"],
    ["a barrel", "src/engines/index.ts"],
    ["the root barrel", "src/index.ts"],
    ["a file outside src/", "test/utilities.ts"],
    ["a benchmark reference", "test/benchmarks/references/string-buffer-strategy-base.ts"],
    ["documentation under src/", "src/search-strategies/regex/README.md"],
    ["a lint config under src/", "src/search-strategies/regex/eslint.config.js"]
  ])("leaves out %s", (_label, file) => {
    expect(filesToMutate([file])).toEqual([]);
  });
});

describe("unselectableFiles", () => {
  it("passes over a plain path", () => {
    expect(unselectableFiles(["src/search-strategies/regex/lean-search-strategy.ts"])).toEqual([]);
  });

  it.each([",", "*", "?", "[", "]", "{", "}", "(", ")", "\\"])("picks out a path containing %s", (character) => {
    const file = `src/a${character}b.ts`;
    expect(unselectableFiles([file])).toEqual([file]);
  });
});
