/**
 * Removing a file that may still be held for a moment: on Windows a file the decoder process had open
 * (killed meanwhile) or an antivirus is scanning refuses to go for a short while (`EBUSY`, `EPERM`).
 * @module
 */
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Removes `file` (nothing to do when it isn't there), trying again up to `attempts` times, `delayMs` apart, while
 * the removal fails; resolves whether it went in the end, never throws.
 */
export async function removeWithRetry(
  file: string,
  { attempts = 5, delayMs = 200, remove = (target: string) => rm(target, { force: true }) } = {},
): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      await remove(file);
      return true;
    } catch {
      if (attempt >= attempts) return false;
      await sleep(delayMs);
    }
  }
}
