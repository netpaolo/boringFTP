export interface ParallelOptions<W> {
  /** Stops handing out new items (e.g. on cancellation). */
  stop?: () => boolean;
  /**
   * Prepares an additional worker (all but the first) before it takes items.
   * If it fails, the worker retires and its items go to the others.
   */
  prepare?: (worker: W, index: number) => Promise<void>;
  /** Called when an additional worker retires. */
  onWorkerFailed?: (index: number, err: unknown) => void;
}

/**
 * Processes the items with several workers in parallel: each takes the next free item.
 * The first worker is never retired, so every item gets processed.
 * `fn` must handle errors of single items itself; an unhandled error stops everything.
 */
export async function runParallel<W, T>(workers: W[], items: T[], fn: (worker: W, item: T) => Promise<void>, opts: ParallelOptions<W> = {}): Promise<void> {
  if (!workers.length) throw new Error('runParallel: no workers');
  let next = 0;
  let failed: unknown;
  const take = (): T | undefined => {
    if (failed !== undefined || opts.stop?.() || next >= items.length) return undefined;
    return items[next++];
  };
  const active = workers.slice(0, Math.max(1, Math.min(workers.length, items.length)));
  await Promise.all(
    active.map(async (w, i) => {
      if (i > 0 && opts.prepare) {
        try {
          await opts.prepare(w, i);
        } catch (err) {
          opts.onWorkerFailed?.(i, err);
          return;
        }
      }
      for (let item = take(); item !== undefined; item = take()) {
        try {
          await fn(w, item);
        } catch (err) {
          failed = err;
          throw err;
        }
      }
    }),
  );
}
