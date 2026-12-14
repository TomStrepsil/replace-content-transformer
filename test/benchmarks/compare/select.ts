import { execFileSync } from "node:child_process";
import path from "node:path";
import ts from "typescript";

/** What a subject uses: one export of a module, or the whole module. Paths are relative to the repository root. */
export interface Use {
  module: string;
  export?: string;
}

export interface SourceGraph {
  /**
   * The repository files a subject's uses run: each named import's declaring
   * file and what that imports, and the barrels it was imported through.
   */
  closureOf(uses: Use[]): Set<string>;
}

const MEASURED_SOURCE = "src/";

const RUNTIME_SENSITIVE_DIRECTORIES = ["src/adapters/", "src/engines/"];
const RUNTIME_SENSITIVE_FILES = new Set([
  "src/join-text.ts",
  "src/search-strategies/held-text.ts",
  "src/search-strategies/string-anchor/partial-match-length.ts"
]);

function isTypeOnlyDeclaration(declaration: ts.Declaration): boolean {
  return ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration);
}

export function createSourceGraph(repoRoot: string): SourceGraph {
  const configPath = path.join(repoRoot, "tsconfig.json");
  const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    }
  })!;
  const program = ts.createProgram(config.fileNames, config.options);
  const checker = program.getTypeChecker();

  const relative = (fileName: string) => path.relative(repoRoot, fileName).split(path.sep).join("/");
  const isInRepository = (sourceFile: ts.SourceFile) =>
    !sourceFile.isDeclarationFile && !relative(sourceFile.fileName).startsWith("..") && !program.isSourceFileFromExternalLibrary(sourceFile);

  const resolve = (symbol: ts.Symbol) => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);

  function reExportingFiles(symbol: ts.Symbol): ts.SourceFile[] {
    const files: ts.SourceFile[] = [];
    let alias: ts.Symbol | undefined = symbol;
    while (alias && alias.flags & ts.SymbolFlags.Alias) {
      files.push(...(alias.declarations ?? []).map((declaration) => declaration.getSourceFile()).filter(isInRepository));
      alias = checker.getImmediateAliasedSymbol(alias);
    }
    return files;
  }

  function declaringFiles(symbol: ts.Symbol): ts.SourceFile[] {
    const declarations = resolve(symbol).declarations ?? [];
    if (declarations.every(isTypeOnlyDeclaration)) return [];
    return declarations.map((declaration) => declaration.getSourceFile()).filter(isInRepository);
  }

  function moduleFile(specifier: ts.Expression): ts.SourceFile | undefined {
    const declaration = checker.getSymbolAtLocation(specifier)?.valueDeclaration;
    return declaration && ts.isSourceFile(declaration) && isInRepository(declaration) ? declaration : undefined;
  }

  function dependenciesOf(sourceFile: ts.SourceFile, barrels: Set<ts.SourceFile>): ts.SourceFile[] {
    const files: ts.SourceFile[] = [];
    const named = (elements: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>, specifier: ts.Expression) => {
      const barrel = moduleFile(specifier);
      for (const element of elements) {
        if (element.isTypeOnly) continue;
        const symbol = checker.getSymbolAtLocation(element.name);
        if (!symbol) continue;
        const declaring = declaringFiles(symbol);
        if (declaring.length === 0) continue;
        files.push(...declaring);
        if (barrel) barrels.add(barrel);
        for (const reExporting of reExportingFiles(symbol)) barrels.add(reExporting);
      }
    };
    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.isTypeOnly) continue;
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings) && !clause.name) named(bindings.elements, statement.moduleSpecifier);
        else {
          const target = moduleFile(statement.moduleSpecifier);
          if (target) files.push(target);
        }
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
        if (statement.exportClause && ts.isNamedExports(statement.exportClause)) named(statement.exportClause.elements, statement.moduleSpecifier);
        else {
          const target = moduleFile(statement.moduleSpecifier);
          if (target) files.push(target);
        }
      }
    }
    return files;
  }

  function entryFiles({ module, export: exported }: Use, barrels: Set<ts.SourceFile>): ts.SourceFile[] {
    const sourceFile = program.getSourceFile(path.join(repoRoot, module));
    if (!sourceFile) throw new Error(`${module} isn't part of the program`);
    if (exported === undefined) return [sourceFile];
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile)!;
    const symbol = checker.getExportsOfModule(moduleSymbol).find(({ name }) => name === exported);
    if (!symbol) throw new Error(`${module} has no export ${exported}`);
    barrels.add(sourceFile);
    for (const reExporting of reExportingFiles(symbol)) barrels.add(reExporting);
    return declaringFiles(symbol);
  }

  return {
    closureOf(uses) {
      const visited = new Set<ts.SourceFile>();
      const barrels = new Set<ts.SourceFile>();
      const pending = uses.flatMap((use) => entryFiles(use, barrels));
      while (pending.length > 0) {
        const sourceFile = pending.pop()!;
        if (visited.has(sourceFile)) continue;
        visited.add(sourceFile);
        pending.push(...dependenciesOf(sourceFile, barrels));
      }
      return new Set([...visited, ...barrels].map(({ fileName }) => relative(fileName)));
    }
  };
}

/** The changed files under `src/`: both sides run this checkout's harnesses and subjects, so a change outside `src/` can't make them measure apart. */
export function measuredChanges(changedFiles: string[]): string[] {
  return changedFiles.filter((file) => file.startsWith(MEASURED_SOURCE));
}

/**
 * The subjects whose closure on either side includes a changed file under
 * `src/`, given each side's closures by subject, and every subject only one
 * side has, which is reported as new or removed.
 */
export function selectSubjects(closuresBySide: Map<string, Set<string>>[], changedFiles: string[]): string[] {
  const measured = measuredChanges(changedFiles);
  const ids = new Set(closuresBySide.flatMap((closures) => [...closures.keys()]));
  return [...ids].filter((id) =>
    closuresBySide.some((closures) => {
      const closure = closures.get(id);
      return !closure || measured.some((file) => closure.has(file));
    })
  );
}

function isRuntimeSensitive(file: string): boolean {
  return RUNTIME_SENSITIVE_DIRECTORIES.some((directory) => file.startsWith(directory)) || RUNTIME_SENSITIVE_FILES.has(file);
}

/**
 * Every runtime when a subject that both sides have runs, on either, a changed
 * file whose cost is known to vary by runtime, otherwise Node alone. A subject
 * only one side has is reported as new or removed, not measured.
 */
export function runtimesFor(closuresBySide: Map<string, Set<string>>[], changedFiles: string[]): "all" | "node" {
  const sensitive = changedFiles.filter(isRuntimeSensitive);
  const isMeasured = (id: string) => closuresBySide.every((closures) => closures.has(id));
  const isRun = (file: string) => closuresBySide.some((closures) => [...closures].some(([id, closure]) => isMeasured(id) && closure.has(file)));
  return sensitive.some(isRun) ? "all" : "node";
}

function git(repoRoot: string, ...args: string[]): string[] {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).split("\n").filter(Boolean);
}

export function mergeBase(repoRoot: string, baseRef: string, headRef = "HEAD"): string {
  return git(repoRoot, "merge-base", baseRef, headRef)[0];
}

/**
 * The files that differ between `base` and `headRef`, or, without one, the
 * working tree including untracked files. A renamed file is listed at both
 * paths, as each side's closures have only its own.
 */
export function changedFiles(repoRoot: string, base: string, headRef?: string): string[] {
  const differing = (...commits: string[]) => git(repoRoot, "diff", "--name-only", "--no-renames", ...commits);
  if (headRef) return differing(base, headRef);
  return [...new Set([...differing(base), ...git(repoRoot, "ls-files", "--others", "--exclude-standard")])];
}
