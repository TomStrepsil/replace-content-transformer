import type { Unpaired } from "../protocol.ts";
import type { Machine } from "../runtime.ts";
import type { EraName } from "../subjects/eras.ts";

export const POINT_SCHEMA_VERSION = 1;

export interface Commit {
  sha: string;
  parent: string;
  /** Its place in `main`'s first-parent history, from 1. */
  position: number;
  date: string;
  subject: string;
  version: string;
  era: EraName;
  pr?: number;
}

/** The simulation image a point was measured in: costs from different images don't share a scale. */
export interface Image {
  node: string;
  valgrind: string;
  /** The hash of the files the image was built from, which pin everything in it that a cost depends on. */
  context: string;
  arch: string;
}

export interface PointResult {
  subject: string;
  scenario: string;
  shortStream: boolean;
  /** CodSpeed's estimate of the cycles one run takes, with optimisation off, in its own scaled units. */
  cycles: number;
  instructions: number;
}

/** One commit's simulated costs on Node: `history/<sha>.json` on `gh-pages`. */
export interface Point {
  schemaVersion: typeof POINT_SCHEMA_VERSION;
  commit: Commit;
  image: Image;
  /** The hash of the benchmark files that shaped its costs: points from different harnesses don't share a workload. */
  harness: string;
  machine: Machine;
  measuredAt: string;
  results: PointResult[];
  /** Each subject or scenario with no result, and why: the commit can't express it, or its output was wrong. */
  gaps: Unpaired[];
}

const PR_NUMBER = /\(#(\d+)\)$/;

export function withPr(commit: Omit<Commit, "pr">): Commit {
  const pr = PR_NUMBER.exec(commit.subject)?.[1];
  return { ...commit, ...(pr && { pr: Number(pr) }) };
}

export const sameImage = (x: Image, y: Image) => x.context === y.context && x.arch === y.arch;
