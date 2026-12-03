import type { LoadedSubjects, LoadFailure, Subject } from "./types.ts";

export type { LoadedSubjects, LoadFailure, Scenario, Subject, WorkCounts } from "./types.ts";

const SUITES: { suite: Subject["suite"]; module: string; load(): Promise<LoadedSubjects> }[] = [
  {
    suite: "algorithm",
    module: "test/benchmarks/compare/subjects/algorithm.ts",
    load: async () => (await import("./algorithm.ts")).algorithmSubjects()
  },
  {
    suite: "api",
    module: "test/benchmarks/compare/subjects/api.ts",
    load: async () => (await import("./api.ts")).apiSubjects()
  },
  {
    suite: "regex-shapes",
    module: "test/benchmarks/compare/subjects/regex-shapes.ts",
    load: async () => ({ subjects: (await import("./regex-shapes.ts")).regexShapesSubjects(), failures: [] })
  }
];

/** Every suite's subjects, each suite loaded on its own, so one that can't be loaded against the side measured leaves the others. */
export async function subjects(): Promise<LoadedSubjects> {
  const loaded: LoadedSubjects = { subjects: [], failures: [] };
  for (const { suite, module, load } of SUITES) {
    try {
      const { subjects, failures } = await load();
      loaded.subjects.push(...subjects);
      loaded.failures.push(...failures);
    } catch (error) {
      loaded.failures.push({ module, suite, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return loaded;
}

/** The load failure that explains why a subject is missing: its whole suite's, or that of a module it uses. */
export function loadFailureOf(subject: Subject, failures: LoadFailure[]): LoadFailure | undefined {
  return failures.find(({ module, suite }) => suite === subject.suite || subject.uses.some((use) => use.module === module));
}
