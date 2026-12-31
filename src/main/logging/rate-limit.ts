/**
 * A limit on how often something happens, so a renderer stuck in an error loop can't flood the log. Pure.
 * @module
 */

/** Tells whether one more event is allowed, and how many were refused since the last allowed one. */
export type RateLimiter = () => { allowed: boolean; dropped: number };

/** At most `limit` events per `windowMs`. */
export function createRateLimiter(limit: number, windowMs: number, now: () => number = Date.now): RateLimiter {
  let start = -Infinity;
  let count = 0;
  let dropped = 0;
  return () => {
    const time = now();
    if (time - start >= windowMs) {
      start = time;
      count = 0;
    }
    if (count >= limit) {
      dropped += 1;
      return { allowed: false, dropped };
    }
    count += 1;
    const refused = dropped;
    dropped = 0;
    return { allowed: true, dropped: refused };
  };
}
