import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  isExportDeclaration,
  isImportDeclaration,
  isNamedExports,
  isNamedImports,
  SyntaxKind,
  type Declaration,
  type ExportSpecifier,
  type Expression,
  type ImportSpecifier,
  type SourceFile
} from "typescript/ast";
import { API, flattenDiagnosticMessage, SymbolFlags, type NodeHandle, type Symbol as TsSymbol } from "typescript/async";

/** What a subject uses: one export of a module, or the whole module. Paths are relative to the repository root. */
export interface Use {
  module: string;
  export?: string;
}

/** Backed by a compiler process, which disposing of the graph ends. */
export interface SourceGraph extends AsyncDisposable {
  /**
   * The repository files a subject's uses run: each named import's declaring
   * file and what that imports, and the barrels it was imported through.
   */
  closureOf(uses: Use[]): Promise<Set<string>>;
}

const MEASURED_SOURCE = "src/";

const RUNTIME_SENSITIVE_DIRECTORIES = ["src/adapters/", "src/engines/"];
const RUNTIME_SENSITIVE_FILES = new Set([
  "src/join-text.ts",
  "src/search-strategies/held-text.ts",
  "src/search-strategies/string-anchor/partial-match-length.ts"
]);

const TYPE_ONLY_DECLARATIONS = new Set([SyntaxKind.InterfaceDeclaration, SyntaxKind.TypeAliasDeclaration]);

export async function createSourceGraph(repoRoot: string): Promise<SourceGraph> {
  const api = new API({ cwd: repoRoot });
  const { fileNames, options, errors } = await api.parseConfigFile(path.join(repoRoot, "tsconfig.json"));
  if (errors.length > 0) throw new Error(errors.map((error) => flattenDiagnosticMessage(error, "\n")).join("\n"));
  const program = await api.createProgram(fileNames, options);
  const { checker } = program.getProject();

  const relative = (fileName: string) => path.relative(repoRoot, fileName).split(path.sep).join("/");
  const isInRepository = async (sourceFile: SourceFile) =>
    !sourceFile.isDeclarationFile && !relative(sourceFile.fileName).startsWith("..") && !(await program.isSourceFileFromExternalLibrary(sourceFile));

  const resolve = (symbol: TsSymbol) => (symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);

  async function sourceFilesOf(declarations: readonly NodeHandle<Declaration>[]): Promise<SourceFile[]> {
    const files: SourceFile[] = [];
    for (const declaration of declarations) {
      const sourceFile = (await program.getSourceFileByPath(declaration.path))!;
      if (await isInRepository(sourceFile)) files.push(sourceFile);
    }
    return files;
  }

  async function reExportingFiles(symbol: TsSymbol): Promise<SourceFile[]> {
    const files: SourceFile[] = [];
    let alias: TsSymbol | undefined = symbol;
    while (alias && alias.flags & SymbolFlags.Alias) {
      files.push(...(await sourceFilesOf(alias.declarations)));
      alias = await checker.getImmediateAliasedSymbol(alias);
    }
    return files;
  }

  async function declaringFiles(symbol: TsSymbol): Promise<SourceFile[]> {
    const { declarations } = await resolve(symbol);
    return declarations.every(({ kind }) => TYPE_ONLY_DECLARATIONS.has(kind)) ? [] : sourceFilesOf(declarations);
  }

  async function moduleFile(specifier: Expression): Promise<SourceFile | undefined> {
    const declaration = (await checker.getSymbolAtLocation(specifier))?.valueDeclaration;
    return declaration?.kind === SyntaxKind.SourceFile ? (await sourceFilesOf([declaration]))[0] : undefined;
  }

  async function dependenciesOf(sourceFile: SourceFile, barrels: Set<SourceFile>): Promise<SourceFile[]> {
    const files: SourceFile[] = [];
    const named = async (elements: readonly (ImportSpecifier | ExportSpecifier)[], specifier: Expression) => {
      const barrel = await moduleFile(specifier);
      for (const element of elements) {
        if (element.isTypeOnly) continue;
        const symbol = await checker.getSymbolAtLocation(element.name);
        if (!symbol) continue;
        const declaring = await declaringFiles(symbol);
        if (declaring.length === 0) continue;
        files.push(...declaring);
        if (barrel) barrels.add(barrel);
        for (const reExporting of await reExportingFiles(symbol)) barrels.add(reExporting);
      }
    };
    for (const statement of sourceFile.statements) {
      if (isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.phaseModifier === SyntaxKind.TypeKeyword) continue;
        const bindings = clause?.namedBindings;
        if (bindings && isNamedImports(bindings) && !clause.name) await named(bindings.elements, statement.moduleSpecifier);
        else {
          const target = await moduleFile(statement.moduleSpecifier);
          if (target) files.push(target);
        }
      } else if (isExportDeclaration(statement) && statement.moduleSpecifier && !statement.isTypeOnly) {
        if (statement.exportClause && isNamedExports(statement.exportClause)) await named(statement.exportClause.elements, statement.moduleSpecifier);
        else {
          const target = await moduleFile(statement.moduleSpecifier);
          if (target) files.push(target);
        }
      }
    }
    return files;
  }

  async function entryFiles({ module, export: exported }: Use, barrels: Set<SourceFile>): Promise<SourceFile[]> {
    const sourceFile = await program.getSourceFile(path.join(repoRoot, module));
    if (!sourceFile) throw new Error(`${module} isn't part of the program`);
    if (exported === undefined) return [sourceFile];
    const moduleSymbol = (await checker.getSymbolAtLocation(sourceFile))!;
    const symbol = (await checker.getExportsOfModule(moduleSymbol)).find(({ name }) => name === exported);
    if (!symbol) throw new Error(`${module} has no export ${exported}`);
    barrels.add(sourceFile);
    for (const reExporting of await reExportingFiles(symbol)) barrels.add(reExporting);
    return declaringFiles(symbol);
  }

  return {
    [Symbol.asyncDispose]: () => api.close(),
    async closureOf(uses) {
      const visited = new Set<SourceFile>();
      const barrels = new Set<SourceFile>();
      const pending: SourceFile[] = [];
      for (const use of uses) pending.push(...(await entryFiles(use, barrels)));
      while (pending.length > 0) {
        const sourceFile = pending.pop()!;
        if (visited.has(sourceFile)) continue;
        visited.add(sourceFile);
        pending.push(...(await dependenciesOf(sourceFile, barrels)));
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
