/**
 * Waiting for the page to be painted, before asking the main process for work that blocks it.
 * @module
 */

/**
 * Resolves once a frame has been painted (two animation frames: the first runs before the paint).
 * A hidden or minimized window gets no animation frame, so `fallbackMs` resolves it anyway.
 */
export function afterPaint(
  requestFrame: (callback: () => void) => unknown = (callback) => requestAnimationFrame(callback),
  fallbackMs = 2000,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, fallbackMs);
    requestFrame(() =>
      requestFrame(() => {
        clearTimeout(timer);
        resolve();
      }),
    );
  });
}
