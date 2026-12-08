import { validateAtLeast } from "./number-validation.js";

describe("validateAtLeast", () => {
  it("names the option, the minimum and the value received", () => {
    expect(() => validateAtLeast("factor", 0.5, 1)).toThrow(
      "factor must be a number of at least 1 (or Infinity), received 0.5"
    );
  });
});
