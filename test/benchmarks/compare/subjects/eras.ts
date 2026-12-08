/**
 * The package's API eras, newest first, each known by the engine or
 * replacement processor only it exports. The public-API drivers route each
 * era's exports onto the same subjects, and the performance history marks
 * where a commit's era changes.
 */
export const ERAS = [
  { name: "v4", engine: "SerialTransformEngine" },
  { name: "v2–v3", engine: "SyncReplacementTransformEngine" },
  { name: "v1", engine: "FunctionReplacementProcessor" }
] as const;

export type EraName = (typeof ERAS)[number]["name"];
