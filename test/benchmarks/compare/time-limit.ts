const MS_PER_S = 1000;

/** Settles as `work` does, or rejects once `limitMs` passes first, keeping the event loop alive meanwhile, so a promise left pending forever is reported rather than ending the process. */
export async function withinTimeLimit<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`didn't finish within ${limitMs / MS_PER_S} s`)), limitMs);
  });
  try {
    return await Promise.race([work, expiry]);
  } finally {
    clearTimeout(timer);
  }
}
