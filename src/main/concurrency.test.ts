import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';

import { createLimiter, forEachConcurrent } from './concurrency';

/** A task that records how many run at once. */
function gauge() {
  const seen = { running: 0, most: 0 };
  const task = async (ms = 2) => {
    seen.running += 1;
    seen.most = Math.max(seen.most, seen.running);
    await delay(ms);
    seen.running -= 1;
  };
  return { seen, task };
}

describe('createLimiter', () => {
  it('never runs more than the limit, and goes on after a failure', async () => {
    const limit = createLimiter(3);
    const { seen, task } = gauge();
    const failing = limit(async () => {
      await task();
      throw new Error('no');
    });
    await Promise.all([expect(failing).rejects.toThrow('no'), ...Array.from({ length: 9 }, () => limit(() => task()))]);
    expect(seen.most).toBe(3);
    expect(seen.running).toBe(0);
  });
});

describe('forEachConcurrent', () => {
  it('starts the items in order, no more than the limit at a time', async () => {
    const started: number[] = [];
    const { seen, task } = gauge();
    await forEachConcurrent([...Array(20).keys()], 4, async (item) => {
      started.push(item);
      await task((item % 3) + 1);
    });
    expect(started).toEqual([...Array(20).keys()]);
    expect(seen.most).toBe(4);
  });

  it('starts nothing once stopped, and waits for what is under way', async () => {
    let stopped = false;
    const done: number[] = [];
    await forEachConcurrent(
      [...Array(20).keys()],
      4,
      async (item) => {
        if (item === 5) stopped = true;
        await delay(3);
        done.push(item);
      },
      () => stopped,
    );
    expect(done.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('waits for the other calls before rejecting', async () => {
    const done: number[] = [];
    const run = forEachConcurrent([0, 1, 2, 3, 4, 5], 3, async (item) => {
      if (item === 0) throw new Error('first');
      await delay(5);
      done.push(item);
    });
    await expect(run).rejects.toThrow('first');
    expect(done).toEqual([1, 2]);
  });
});
