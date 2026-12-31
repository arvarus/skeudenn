/**
 * Bounded retry of the load of the application's page (ADR 0037).
 * @module
 */

/** Chromium's `ERR_ABORTED`: a load superseded by another one, not a failure. */
const ERR_ABORTED = -3;

/** What the guard does to one window, and its limits. */
export interface PageLoadGuardOptions {
  /** Loads (or loads again) the application's page. */
  load: () => void;
  /** Called once, when the page failed to load after every retry. */
  onGiveUp: () => void;
  /** Receives one line per retry or give-up. */
  log: (message: string) => void;
  /** Loads after the first one. */
  maxRetries?: number;
  /** Pause before a retry, in milliseconds. */
  retryDelayMs?: number;
  /**
   * How long the page may take to report itself loaded. A load can be lost without any failure event
   * (Chromium's network service restarting under it), so silence counts as a failure.
   */
  watchdogMs?: number;
}

/** Watches the loading of one window's page. */
export interface PageLoadGuard {
  /** Loads the page for the first time. */
  start(): void;
  /** Reports a `did-fail-load` of the window. */
  failed(errorCode: number, isMainFrame: boolean): void;
  /** Reports that the page is running: the guard then does nothing more. */
  loaded(): void;
  /** Stops watching (the window is gone). */
  dispose(): void;
}

/** Builds a {@link PageLoadGuard}. It loads at most `1 + maxRetries` times, then gives up, so it can't loop. */
export function createPageLoadGuard({
  load,
  onGiveUp,
  log,
  maxRetries = 3,
  retryDelayMs = 1000,
  watchdogMs = 30_000,
}: PageLoadGuardOptions): PageLoadGuard {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  let settled = false;
  let waitingToRetry = false;

  const attempt = () => {
    waitingToRetry = false;
    timer = setTimeout(() => retry('no answer from the page'), watchdogMs);
    load();
  };

  const retry = (reason: string) => {
    clearTimeout(timer);
    if (retries >= maxRetries) {
      settled = true;
      log(`[startup] page not loaded (${reason}), giving up`);
      onGiveUp();
      return;
    }
    retries += 1;
    waitingToRetry = true;
    log(`[startup] page not loaded (${reason}), retry ${retries}/${maxRetries}`);
    timer = setTimeout(attempt, retryDelayMs);
  };

  const stop = () => {
    settled = true;
    clearTimeout(timer);
  };

  return {
    start: attempt,
    failed(errorCode, isMainFrame) {
      if (settled || waitingToRetry || !isMainFrame || errorCode === ERR_ABORTED) return;
      retry(`error ${errorCode}`);
    },
    loaded: stop,
    dispose: stop,
  };
}
