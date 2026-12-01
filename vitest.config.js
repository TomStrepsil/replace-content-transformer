import { configDefaults, defineConfig } from "vitest/config";
import env from "./test/vitest.env.js";

const isCI = env.isCI();

export default defineConfig(({ mode }) => ({
  test: {
    include: ["**/*.test.ts"],
    exclude: [...configDefaults.exclude, ".stryker-tmp/**"],
    globals: true,
    provide: { fuzz: mode === "fuzz" },
    ...(mode === "fuzz" ? { testTimeout: 0 } : {}),
    reporters: isCI ? ["default", "github-actions", "junit"] : ["default"],
    outputFile: isCI ? { junit: "./test-results/junit.xml" } : undefined,
    coverage: {
      include: ["src/**/*.ts", "benchmarks/**/*.ts"],
      exclude: ["**/index.ts", "**/*.d.ts", "**/*.bench.ts"]
    }
  }
}));
