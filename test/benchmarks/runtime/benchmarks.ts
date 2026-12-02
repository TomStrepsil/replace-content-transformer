import { bench, run, group, do_not_optimize } from "mitata";
import {
  benchmarkDefinitions,
  executeBenchmark,
  executeBenchmarkAsync,
  type BenchmarkDefinition
} from "./benchmark-definitions.ts";
import { apiSubjects } from "../compare/subjects/api.ts";

/**
 * Mitata Benchmark Suite - Cross-Runtime Performance Measurement
 *
 * This benchmark suite provides:
 * - Comparative performance across all scenarios
 * - Cross-runtime comparison (Bun vs Deno vs Node.js)
 *
 * Usage (from test/benchmarks; each `pre` step compiles to build/ first, so every runtime
 * runs the same tsc output):
 * - Bun: npm run bench:bun
 * - Deno: npm run bench:deno
 * - Node: npm run bench:node
 */

const runtime = (() => {
  if (typeof globalThis !== "undefined" && "Bun" in globalThis) return "Bun";
  if (typeof globalThis !== "undefined" && "Deno" in globalThis) return "Deno";
  return "Node.js";
})();

const isJsonMode = (() => {
  if (typeof process !== "undefined" && process.argv?.includes("--json"))
    return true;
  if (typeof globalThis !== "undefined" && "Deno" in globalThis) {
    return globalThis.Deno.args?.includes("--json");
  }
  if (typeof globalThis !== "undefined" && "Bun" in globalThis) {
    return globalThis.Bun.argv?.includes("--json");
  }
  return false;
})();

if (!isJsonMode) {
  console.log(`🚀 Running benchmarks on ${runtime}`);
  console.log(
    `📊 ${
      Object.values(benchmarkDefinitions).flat().length
    } scenarios to benchmark\n`
  );
}
group("🎯 Baseline Performance", () => {
  benchmarkDefinitions.baseline.forEach((definition: BenchmarkDefinition) => {
    bench(definition.name, () => {
      executeBenchmark(definition);
    });
  });
});
group("🔗 Cross-Boundary Matching", () => {
  benchmarkDefinitions.crossBoundary.forEach(
    (definition: BenchmarkDefinition) => {
      bench(definition.name, () => {
        executeBenchmark(definition);
      });
    }
  );
});
group("📦 Multi-Chunk Streaming", () => {
  benchmarkDefinitions.multiChunk.forEach((definition: BenchmarkDefinition) => {
    bench(definition.name, () => {
      executeBenchmark(definition);
    });
  });
});
group("⚡ Scaling & Optimization", () => {
  benchmarkDefinitions.scaling.forEach((definition: BenchmarkDefinition) => {
    bench(definition.name, () => {
      executeBenchmark(definition);
    });
  });
});
group("🧱 Match-Dense Output", () => {
  benchmarkDefinitions.matchDense.forEach((definition: BenchmarkDefinition) => {
    if (!isJsonMode) {
      const { chunkCount } = executeBenchmark(definition);
      console.log(`${definition.name}: ${chunkCount} output chunks`);
    }
    bench(definition.name, () => {
      executeBenchmark(definition);
    });
  });
});
group("🔄 Async Replacement Performance", () => {
  // First two replace synchronously, as baselines
  benchmarkDefinitions.async
    .slice(0, 2)
    .forEach((definition: BenchmarkDefinition) => {
      bench(definition.name, () => {
        executeBenchmark(definition);
      });
    });

  // Remaining six replace asynchronously
  benchmarkDefinitions.async
    .slice(2)
    .forEach((definition: BenchmarkDefinition) => {
      bench(definition.name, async () => {
        await executeBenchmarkAsync(definition);
      });
    });
});

const api = apiSubjects();
if (api.failures.length > 0) {
  throw new Error(`The web adapter benchmarks can't load: ${api.failures.map(({ module, message }) => `${module}: ${message}`).join("; ")}`);
}
const adapterSubjects = api.subjects.filter(
  ({ labels: [strategy, adapter, engine] }) => strategy === "string-anchor" && adapter.startsWith("web-") && engine === "serial"
);
for (const subject of adapterSubjects) {
  for (const scenario of subject.scenarios) await scenario.check();
}
for (const scenarioName of adapterSubjects[0].scenarios.map(({ name }) => name)) {
  group(`🌐 Web Adapters, ${scenarioName}`, () => {
    for (const { labels, scenarios } of adapterSubjects) {
      const scenario = scenarios.find(({ name }) => name === scenarioName)!;
      bench(labels[1], async () => {
        do_not_optimize(await scenario.run());
      });
    }
  });
}

bench(`Runtime: ${runtime}`, () => {
  let sum = 0;
  for (let i = 0; i < 1000; i++) {
    sum += i;
  }
  return do_not_optimize(sum);
});

if (isJsonMode) {
  run({ format: "json" });
} else {
  run();
}
