const BARREL = /(^|\/)index\.ts$/;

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
