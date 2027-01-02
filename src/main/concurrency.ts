/**
 * Bounded concurrency for the disk accesses of the library runs: on a network share each one is a round
 * trip, so a few at a time go much faster than one by one.
 * @module
 */

/** How many directories the folder walk lists, and books the `.nfo` step handles, at once. */
export const DISK_CONCURRENCY = 8;

/** Runs the tasks given to it, at most `limit` at a time, the others waiting in the order they came. */
export function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    // A task woken up takes over the place of the one that ended: `running` doesn't move.
    if (running < limit) running += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

/**
 * Calls `run` for each item, at most `limit` at a time, starting them in order. Nothing more is started
 * once `stopped` says so or a call has rejected; either way it only settles when the calls under way
 * have, rejecting with the first error.
 */
export async function forEachConcurrent<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
  stopped: () => boolean = () => false,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (next < items.length && !failure && !stopped()) {
      const item = items[next++];
      try {
        await run(item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  // TypeScript doesn't see the assignment made in the workers.
  const failed = failure as { error: unknown } | null;
  if (failed) throw failed.error;
}
