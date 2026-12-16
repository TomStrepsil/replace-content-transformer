import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

const exposedGarbageCollector = (): (() => void) => {
  if (typeof Bun !== "undefined") return () => Bun.gc(true);
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
};

export const collectGarbage = exposedGarbageCollector();
