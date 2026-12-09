/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  vitest: { configFile: "vitest.config.js" },
  coverageAnalysis: "perTest",
  timeoutFactor: 3,
  mutate: ["src/**/*.ts", "!src/**/*.test.ts", "!src/**/*.d.ts", "!src/**/index.ts"],
  ignorePatterns: ["/*", "!/src", "!/test", "!/package.json", "!/vitest.config.js"],
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/mutation.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  incrementalFile: "reports/mutation/stryker-incremental.json",
  clearTextReporter: { allowEmojis: true, reportTests: false, reportMutants: true, reportScoreTable: true }
};
