import type { LoadedSubjects, LoadFailure, LoadOptions, Subject, SubjectLoad } from "./types.ts";

export type { LoadedSubjects, LoadFailure, LoadOptions, Scenario, Subject, SubjectLoad, WorkCounts } from "./types.ts";

const HARNESSES = "test/benchmarks/harnesses/";

const SUITES: { suite: Subject["suite"]; module: string; load(options: LoadOptions): Promise<LoadedSubjects> }[] = [
  {
    suite: "algorithm",
    module: "test/benchmarks/compare/subjects/algorithm.ts",
    load: async ({ only, ownTooling, ownCopies }) => (await import("./algorithm.ts")).algorithmSubjects({ modules: only?.modules, ownTooling, ownCopies })
  },
  {
    suite: "api",
    module: "test/benchmarks/compare/subjects/api.ts",
    load: async () => (await import("./api.ts")).apiSubjects()
  },
  {
    suite: "regex-shapes",
    module: "test/benchmarks/compare/subjects/regex-shapes.ts",
    load: async () => ({ subjects: (await import("./regex-shapes.ts")).regexShapesSubjects(), failures: [], ownCopies: [] })
  }
];

/**
 * Every suite's subjects, each suite loaded on its own, so one that can't be
 * loaded against the side measured leaves the others. With `only`, just what
 * that names is loaded, so that what else a side can or can't load doesn't
 * change the process its subject is measured in.
 */
export async function subjects(options: LoadOptions = {}): Promise<LoadedSubjects> {
  const loaded: LoadedSubjects = { subjects: [], failures: [], ownCopies: [] };
  for (const { suite, module, load } of SUITES) {
    if (options.only && options.only.suite !== suite) continue;
    try {
      const { subjects, failures, ownCopies } = await load(options);
      loaded.subjects.push(...subjects);
      loaded.failures.push(...failures);
      loaded.ownCopies.push(...ownCopies);
    } catch (error) {
      loaded.failures.push({ module, suite, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return loaded;
}

/** What a process measuring `subject` needs to load: its suite, and for an algorithm subject its harness module alone. */
export function loadOf({ suite, uses }: Subject): SubjectLoad {
  return suite === "algorithm" ? { suite, modules: uses.map(({ module }) => module) } : { suite };
}

/** Harness modules that load against the head but not the base, such as ones importing a file the head moved. */
export function harnessesFailingOnBaseAlone(base: LoadedSubjects | Error, head: LoadedSubjects | Error): string[] {
  if (base instanceof Error || head instanceof Error) return [];
  return base.failures
    .filter(({ module, suite }) => !suite && module.startsWith(HARNESSES) && !head.failures.some((failure) => failure.module === module))
    .map(({ module }) => module);
}

/** The load failure that explains why a subject is missing: its whole suite's, or that of a module it uses. */
export function loadFailureOf(subject: Subject, failures: LoadFailure[]): LoadFailure | undefined {
  return failures.find(({ module, suite }) => suite === subject.suite || subject.uses.some((use) => use.module === module));
}
