/**
 * The calls running in the decoder process that report progress and can be stopped (the
 * `STREAMED_METHODS`): one `CallContext` each, made when the call arrives and dropped when it ends. Free of
 * Electron, so it runs under Vitest.
 * @module
 */
import type { CallContext, DecoderProgress } from './protocol';

/** Shortest time between two progress messages of a call (the last one, when the call is done, always goes). */
export const PROGRESS_INTERVAL_MS = 100;

/** The streamed calls in progress, by request id. */
export interface CallTracker {
  /** Registers call `id` and returns its context: progress is sent through `send`, at most every {@link PROGRESS_INTERVAL_MS}. */
  begin(id: number): CallContext;
  /** Aborts the signal of call `id`; ignored when the call is unknown or already over (its answer is on its way). */
  cancel(id: number): void;
  /** Forgets call `id`. */
  end(id: number): void;
}

/** Builds the tracker; `send` posts a progress message to the main process, `now` is the clock (replaced in tests). */
export function createCallTracker(send: (progress: DecoderProgress) => void, now: () => number = Date.now): CallTracker {
  const controllers = new Map<number, AbortController>();
  return {
    begin(id) {
      const controller = new AbortController();
      controllers.set(id, controller);
      let last = Number.NEGATIVE_INFINITY;
      return {
        signal: controller.signal,
        progress(processed, total) {
          const time = now();
          if (processed < total && time - last < PROGRESS_INTERVAL_MS) return;
          last = time;
          send({ type: 'progress', id, processed, total });
        },
      };
    },
    cancel(id) {
      controllers.get(id)?.abort();
    },
    end(id) {
      controllers.delete(id);
    },
  };
}
