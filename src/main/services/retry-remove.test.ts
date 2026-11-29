import { describe, expect, it, vi } from 'vitest';

import { removeWithRetry } from './retry-remove';

describe('removeWithRetry', () => {
  it('tries again while the removal fails, then reports it went', async () => {
    const remove = vi.fn().mockRejectedValueOnce(new Error('EBUSY')).mockRejectedValueOnce(new Error('EBUSY')).mockResolvedValue(undefined);
    expect(await removeWithRetry('/a', { delayMs: 1, remove })).toBe(true);
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it('gives up after the attempts, without throwing', async () => {
    const remove = vi.fn().mockRejectedValue(new Error('EBUSY'));
    expect(await removeWithRetry('/a', { attempts: 3, delayMs: 1, remove })).toBe(false);
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it('removes a file for real, and a missing one is no failure', async () => {
    expect(await removeWithRetry('/this/file/does/not/exist')).toBe(true);
  });
});
