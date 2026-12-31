import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { afterPaint } from './after-paint';

describe('afterPaint', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves after the second animation frame', async () => {
    const frames: (() => void)[] = [];
    const done = vi.fn();
    void afterPaint((callback) => frames.push(callback)).then(done);

    frames[0]();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    frames[1]();
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toHaveBeenCalledOnce();
  });

  it('resolves anyway in a window that gets no frame', async () => {
    const done = vi.fn();
    void afterPaint(() => undefined, 100).then(done);

    await vi.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalledOnce();
  });
});
