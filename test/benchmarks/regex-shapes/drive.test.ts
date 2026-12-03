import { RegexSearchStrategy } from "../../../src/search-strategies/regex/search-strategy.ts";
import { drive } from "./drive.ts";

describe("drive", () => {
  it("counts every piece of output reported, text and matches alike", () => {
    const { outputChunks } = drive(new RegexSearchStrategy(/b/), ["ab", "c"]);

    expect(outputChunks).toBe(3);
  });
});
