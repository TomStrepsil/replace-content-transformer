const BARREL = /(^|\/)index\.ts$/;
const PATTERN_CHARACTER = /[,*?[\]{}()\\]/;

/** The changed files Stryker should mutate: TypeScript source under `src/`, without tests, declarations or barrels. */
export function filesToMutate(changedFiles: string[]): string[] {
  return changedFiles.filter(
    (file) =>
      file.startsWith("src/") &&
      file.endsWith(".ts") &&
      !file.endsWith(".test.ts") &&
      !file.endsWith(".d.ts") &&
      !BARREL.test(file)
  );
}

/** The files `--mutate` can't select by name, as it splits on commas and reads each entry as a glob. */
export function unselectableFiles(files: string[]): string[] {
  return files.filter((file) => PATTERN_CHARACTER.test(file));
}
