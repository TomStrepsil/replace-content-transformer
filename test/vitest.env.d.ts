/** The environment, read through `Deno.env` under Deno and `process.env` otherwise. */
declare const env: {
  /** The variable `name`, or `undefined` when it is unset or can't be read, as under Deno without `--allow-env`. */
  get(name: string): string | undefined;
  isCI(): boolean;
};

export default env;
