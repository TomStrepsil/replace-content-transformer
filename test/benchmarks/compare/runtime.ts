import os from "node:os";

export type RuntimeName = "node" | "bun" | "deno";

export interface Machine {
  cpu: string;
  cores: number;
  arch: string;
  platform: string;
}

export function currentRuntime(): RuntimeName {
  if ("Bun" in globalThis) return "bun";
  if ("Deno" in globalThis) return "deno";
  return "node";
}

export function runtimeVersion(): string {
  const versions = process.versions as Record<string, string | undefined>;
  return versions.bun ?? versions.deno ?? process.versions.node;
}

export function machine(): Machine {
  const cpus = os.cpus();
  return { cpu: cpus[0]?.model.trim() ?? "unknown", cores: cpus.length, arch: os.arch(), platform: os.platform() };
}

/**
 * Bytes in use on V8's heap, on Node and Deno. On Bun, JavaScriptCore's heap
 * size changes only at collections, and `bun:jsc`'s `memoryUsage()` counts the
 * allocator's pages, which a repeated run reuses, so its growth settles to 0.
 * Allocation isn't measured there.
 */
export async function heapProbe(): Promise<(() => number) | undefined> {
  if (currentRuntime() === "bun") return undefined;
  try {
    const { getHeapStatistics } = await import("node:v8");
    getHeapStatistics();
    return () => {
      const { used_heap_size, malloced_memory } = getHeapStatistics();
      return used_heap_size + malloced_memory;
    };
  } catch {
    return undefined;
  }
}

/** A small seeded generator (mulberry32), so a process's shuffled order can be replayed. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
