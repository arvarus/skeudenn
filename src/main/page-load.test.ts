import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createPageLoadGuard } from './page-load';

function guard() {
  const load = vi.fn();
  const onGiveUp = vi.fn();
  const created = createPageLoadGuard({ load, onGiveUp, log: () => undefined, maxRetries: 2, retryDelayMs: 10, watchdogMs: 1000 });
  return { guard: created, load, onGiveUp };
}

describe('createPageLoadGuard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing more once the page is running', () => {
    const { guard: page, load, onGiveUp } = guard();
    page.start();
    page.loaded();
    page.failed(-2, true);
    vi.advanceTimersByTime(60_000);

    expect(load).toHaveBeenCalledOnce();
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('loads again after a failed load, then gives up once', () => {
    const { guard: page, load, onGiveUp } = guard();
    page.start();
    page.failed(-2, true);
    vi.advanceTimersByTime(10);
    expect(load).toHaveBeenCalledTimes(2);
    page.failed(-2, true);
    vi.advanceTimersByTime(10);
    page.failed(-2, true);
    page.failed(-2, true);
    vi.advanceTimersByTime(60_000);

    expect(load).toHaveBeenCalledTimes(3);
    expect(onGiveUp).toHaveBeenCalledOnce();
  });

  it('loads again a page lost without any failure event, a bounded number of times', () => {
    const { guard: page, load, onGiveUp } = guard();
    page.start();
    vi.advanceTimersByTime(1010);
    expect(load).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000);

    expect(load).toHaveBeenCalledTimes(3);
    expect(onGiveUp).toHaveBeenCalledOnce();
  });

  it('ignores aborted loads, sub-frames and a second report of the same failure', () => {
    const { guard: page, load } = guard();
    page.start();
    page.failed(-3, true);
    page.failed(-2, false);
    vi.advanceTimersByTime(100);
    expect(load).toHaveBeenCalledOnce();

    page.failed(-2, true);
    page.failed(-2, true);
    vi.advanceTimersByTime(10);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('stops with its window', () => {
    const { guard: page, load, onGiveUp } = guard();
    page.start();
    page.dispose();
    vi.advanceTimersByTime(60_000);

    expect(load).toHaveBeenCalledOnce();
    expect(onGiveUp).not.toHaveBeenCalled();
  });
});
