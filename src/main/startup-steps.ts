/**
 * The start-up of the main process, as timed steps that let it breathe in between (ADR 0037).
 * @module
 */

/** Thrown by a step asked to run after the app started to quit. */
export class StartupCancelled extends Error {}

/** What a step runner depends on, so it can be tested without timers or a clock. */
export interface StepRunnerOptions {
  /** A clock in milliseconds. */
  now: () => number;
  /** Receives one line per step, with its name and duration only (no paths, no titles). */
  log: (message: string) => void;
  /** Hands the event loop back before a step, so Chromium's own messages are processed between two of them. */
  pause: () => Promise<void>;
  /** Whether the app is quitting: no further step then runs. */
  isCancelled: () => boolean;
}

/** Runs one synchronous start-up step, after a pause, and logs how long it held the main process. */
export type StepRunner = <T>(name: string, run: () => T) => Promise<T>;

/** Builds a {@link StepRunner}. A step that throws is logged too, and the error goes to the caller. */
export function createStepRunner({ now, log, pause, isCancelled }: StepRunnerOptions): StepRunner {
  return async <T>(name: string, run: () => T): Promise<T> => {
    await pause();
    if (isCancelled()) throw new StartupCancelled();
    const started = now();
    try {
      return run();
    } finally {
      log(`[startup] ${name}: ${Math.round(now() - started)} ms`);
    }
  };
}
