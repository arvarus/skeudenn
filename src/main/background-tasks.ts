/**
 * How the main process runs what no window waits for (timers, start-up tasks) when it reads the database:
 * a failure is logged, never thrown, and a task stopped by an unreachable database is run again once it
 * is back (ADR 0042).
 * @module
 */
import { DatabaseUnavailableError } from './db/connection';
import { describeError, logDebug } from './logging/debug-log';

/** The unattended tasks of the main process. */
export interface BackgroundTasks {
  /** Runs `task`; never rejects. A task failing on an unreachable database is kept for {@link retry}, once per name. */
  run(name: string, task: () => unknown): Promise<void>;
  /** Runs again the tasks the database stopped: to call once it is back. */
  retry(): void;
}

/** Builds the runner, one for the app. */
export function createBackgroundTasks(): BackgroundTasks {
  const waiting = new Map<string, () => unknown>();
  const run = async (name: string, task: () => unknown) => {
    waiting.delete(name);
    try {
      await task();
    } catch (error) {
      console.error(`Background task failed (${name}):`, error);
      logDebug('warn', 'main', `${name} failed: ${describeError(error)}`);
      if (error instanceof DatabaseUnavailableError) waiting.set(name, task);
    }
  };
  return {
    run,
    retry() {
      for (const [name, task] of [...waiting]) void run(name, task);
    },
  };
}
