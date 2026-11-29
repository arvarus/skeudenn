import { describe, expect, it, vi } from 'vitest';

import { createCallTracker, PROGRESS_INTERVAL_MS } from './call-tracker';

describe('createCallTracker', () => {
  it('gives each call its own signal, aborted by its own cancel only', () => {
    const tracker = createCallTracker(() => undefined);
    const first = tracker.begin(1);
    const second = tracker.begin(2);

    tracker.cancel(2);

    expect(first.signal.aborted).toBe(false);
    expect(second.signal.aborted).toBe(true);
  });

  it('ignores the cancel of a call it does not know or no longer follows', () => {
    const tracker = createCallTracker(() => undefined);
    const context = tracker.begin(1);
    tracker.end(1);

    expect(() => tracker.cancel(1)).not.toThrow();
    expect(() => tracker.cancel(99)).not.toThrow();
    expect(context.signal.aborted).toBe(false);
  });

  it('sends the progress with the id of its call, at most once per interval, and always the last one', () => {
    let time = 1_000;
    const send = vi.fn();
    const context = createCallTracker(send, () => time).begin(7);

    context.progress(1, 10);
    time += 10;
    context.progress(2, 10);
    time += PROGRESS_INTERVAL_MS;
    context.progress(3, 10);
    context.progress(10, 10);

    expect(send.mock.calls.map(([message]) => message)).toEqual([
      { type: 'progress', id: 7, processed: 1, total: 10 },
      { type: 'progress', id: 7, processed: 3, total: 10 },
      { type: 'progress', id: 7, processed: 10, total: 10 },
    ]);
  });
});
