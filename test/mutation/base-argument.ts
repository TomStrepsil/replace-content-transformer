const DEFAULT_BASE = "origin/main";
export const BASE_FLAG = "--base";

/** Takes `--base <ref>` or `--base=<ref>` out of the script's arguments, leaving the rest for `stryker run`. Throws when the ref is missing. */
export function splitBase(args: string[]): { base: string; strykerArgs: string[] } {
  const at = args.findIndex((arg) => arg === BASE_FLAG || arg.startsWith(`${BASE_FLAG}=`));
  if (at === -1) return { base: DEFAULT_BASE, strykerArgs: args };
  const [, inline] = args[at].split(/=(.*)/s);
  const base = inline ?? args[at + 1];
  if (!base || base.startsWith("-")) {
    throw new Error(`${BASE_FLAG} needs a git ref, such as ${BASE_FLAG} origin/main`);
  }
  return { base, strykerArgs: args.toSpliced(at, inline === undefined ? 2 : 1) };
}
