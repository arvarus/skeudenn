/**
 * The run of an Organisation action as React state: what its dialog shows and the step running, kept
 * outside the dialog (ADR 0036), and what the sidebar and the page read of it.
 * @module
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';

import { appRuns } from '@/lib/app-runs';
import type { RunAction, RunSnapshot, Settled, TaskResult } from '@/lib/run-store';
import type { ScanProgress } from '@/shared/library';

/** The run as the dialog's `RunDialog` reads it: whether a step runs, its progress, and its stop. */
export interface RunStatus {
  /** One of the dialog's steps is running. */
  running: boolean;
  /** A stop was asked and the step hasn't answered yet. */
  stopping: boolean;
  /** The latest progress of the step running, null before the first one and between steps. */
  progress: ScanProgress | null;
  /** Asks the step running to stop. */
  stop: () => void;
}

/** What {@link useRunSession} gives a dialog. */
export interface RunSessionHandle<V> {
  /** What the dialog shows when no step runs: the initial view until the dialog writes one. */
  view: V;
  /** Writes the view: a patch merged into it, or a function of the current one. */
  patch: (update: Partial<V> | ((view: V) => V)) => void;
  /**
   * Runs `task` as a step. The store awaits it, so it ends even if the dialog was closed meanwhile (sent
   * to the background): `settle` turns its answer into the view and the outcome the sidebar shows.
   */
  start: <T>(
    task: () => Promise<T>,
    label: string,
    settle: (result: TaskResult<T>, view: V, context: { stopped: boolean }) => Settled<V>,
    progress?: ScanProgress | null,
  ) => Promise<void>;
  /** The step running, for `RunDialog`. */
  run: RunStatus;
  /** What the step running says it does ("Organizing…"), empty between steps. */
  label: string;
}

/** What a dialog says about how its steps are stopped. */
export interface RunSessionOptions {
  /** True for a resynchronization: its progress carries a `step`, and it is stopped through `library.cancelResync()`. */
  resync?: boolean;
  /** How to stop a step, `library.cancelRun()` by default (see `StartOptions.cancel`). */
  cancel?: () => Promise<boolean>;
}

/**
 * The run of `action` for its dialog. The state lives in the {@link appRuns} store, not in the component:
 * `initial` (a constant, so it stays referentially stable) is the view until the dialog writes one, and a
 * dialog mounted again (reopened from the sidebar, or after the page was left and came back) finds the step
 * running or the view its last step left. While the dialog is mounted, a step that ends is not announced in
 * the sidebar.
 */
export function useRunSession<V>(action: RunAction, initial: V, { resync = false, cancel }: RunSessionOptions = {}): RunSessionHandle<V> {
  const snapshot = useSyncExternalStore(appRuns.subscribe, appRuns.getSnapshot);
  useEffect(() => appRuns.attach(), []);

  const mine = snapshot.session?.action === action ? snapshot.session : null;
  const step = mine?.step ?? null;
  const view = (mine?.view ?? initial) as V;

  const patch = useCallback((update: Partial<V> | ((view: V) => V)) => appRuns.setView(action, initial, update), [action, initial]);
  const start = useCallback<RunSessionHandle<V>['start']>(
    (task, label, settle, progress) => appRuns.start(action, initial, task, { label, resync, cancel, progress, settle }),
    [action, initial, resync, cancel],
  );
  const run = useMemo<RunStatus>(
    () => ({ running: step !== null, stopping: step?.stopping ?? false, progress: step?.progress ?? null, stop: () => appRuns.stop() }),
    [step],
  );

  return { view, patch, start, run, label: step?.label ?? '' };
}

/** The run kept (the step running, or how the last one ended) and the sidebar's request to reopen its dialog, for the sidebar and the Organisation page. */
export function useRunSnapshot(): RunSnapshot {
  return useSyncExternalStore(appRuns.subscribe, appRuns.getSnapshot);
}
