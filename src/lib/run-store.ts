/**
 * The state of the action of Paramètres › Organisation that is running (or just ran), kept outside the
 * dialogs so a run can be sent to the background, followed from the sidebar and reopened (ADR 0036).
 * Pure, no DOM, so it is unit-tested; the dialogs and the sidebar read it through the hooks of
 * `src/hooks/use-run-session.ts`, like the views read the `DataStore`.
 * @module
 */
import type { ScanProgress } from '@/shared/library';

/** The actions of Paramètres › Organisation that run in the shared `RunDialog`, in the order the page lists them. */
export const RUN_ACTIONS = [
  'resync',
  'organizeAll',
  'convertCbr',
  'convertDeflate64',
  'cleanup',
  'duplicates',
  'mergeFolder',
  'cleanFolders',
  'emptyDeleted',
] as const;

/** One of the {@link RUN_ACTIONS}. */
export type RunAction = (typeof RUN_ACTIONS)[number];

/**
 * How a run ended, for the sidebar: `done`, `stopped` before the end, `failed`, or `review` when a step
 * that chains with a decision of the user (the check before a conversion, the analysis before a cleanup,
 * the search of duplicates) is over and the dialog waits for it.
 */
export type RunOutcomeStatus = 'done' | 'stopped' | 'failed' | 'review';

/** What the sidebar keeps of a step that ended while its dialog was closed. */
export interface RunOutcome {
  status: RunOutcomeStatus;
  /** One line, translated when the step ended ("3 comics moved"). */
  message: string;
}

/** The step of a session that is running (an action can chain several, one at a time). */
export interface RunStep {
  /** What is running ("Organizing…"), translated when the step started. */
  label: string;
  /** True for a resynchronization: only the progress carrying a `step` is its own. */
  resync: boolean;
  /** The latest progress (`library:scan-progress`), null before the first one. */
  progress: ScanProgress | null;
  /** A stop was asked and the step hasn't answered yet. */
  stopping: boolean;
}

/** The run of one action, from the opening of its dialog until it is closed or dismissed. */
export interface RunSession {
  action: RunAction;
  /**
   * What the dialog shows when no step runs (the count, the plan, the groups, the report…): opaque to
   * the store, owned by the action's dialog. `undefined` until the dialog first writes it.
   */
  view: unknown;
  /** The step running, null between steps. */
  step: RunStep | null;
  /** How the last step ended, when no dialog was open to show it: the sidebar's entry, until it is dismissed or reopened. */
  outcome: RunOutcome | null;
}

/** What {@link RunStore.getSnapshot} returns: replaced (never mutated) at every change. */
export interface RunSnapshot {
  /** The current run, null when nothing is kept. */
  session: RunSession | null;
  /** The action whose dialog the Organisation page has to open, asked by the sidebar (see {@link RunStore.reopen}). */
  reopen: RunAction | null;
}

/** The part of `window.skeudenn` the store reads from; a fake in tests. */
export interface RunSource {
  library: {
    /** Subscribes to `library:scan-progress`; returns the unsubscribe function. */
    onScanProgress(listener: (progress: ScanProgress) => void): () => void;
    /** Stops the run holding the library lock; resolves false when nothing was running. */
    cancelRun(): Promise<boolean>;
    /** Stops the resynchronization; resolves false when none was running. */
    cancelResync(): Promise<boolean>;
  };
}

/** How the task of a step ended: its answer, or a rejection (the dialogs show "The operation failed"). */
export type TaskResult<T> = { ok: true; value: T } | { ok: false };

/** What a dialog makes of the end of a step. */
export interface Settled<V> {
  /** The dialog's new state. */
  view: V;
  /** The sidebar's entry, kept only when the step ended with its dialog closed. */
  outcome: RunOutcome;
}

/** What {@link RunStore.start} takes besides the task. */
export interface StartOptions<T, V> {
  /** What is running, above the progress. */
  label: string;
  /** True for a resynchronization (its progress carries a `step`; stopped through `cancelResync()`). */
  resync?: boolean;
  /** How to stop the step, `cancelRun()` by default (`cancelResync()` for a resynchronization). Resolves false when nothing was running. */
  cancel?: () => Promise<boolean>;
  /** The progress the step starts from (a resynchronization already going when its dialog opened). */
  progress?: ScanProgress | null;
  /**
   * Turns the end of the task into the dialog's next state. Called by the store, whether or not the
   * dialog is still there; `stopped` tells that a stop was asked and not refused.
   */
  settle: (result: TaskResult<T>, view: V, context: { stopped: boolean }) => Settled<V>;
}

/**
 * The settlement of a step that ended on an error shown in the dialog (a refusal of the main process, a
 * rejected call): the view gets the message and the sidebar says it failed.
 */
export function settleFailed<V extends { error: string | null }>(view: V, message: string): Settled<V> {
  return { view: { ...view, error: message }, outcome: { status: 'failed', message } };
}

/** The step being run: what stops it and what it was told. */
interface Running {
  cancel: () => Promise<boolean>;
  /** A stop was asked and the step hasn't refused it. */
  stopped: boolean;
  unsubscribe: () => void;
}

/**
 * Holds the one run of the Organisation actions (the main process's `LibraryRunLock` already allows one at
 * a time) and notifies subscribers. The step's task is awaited here, not in the dialog, so closing the
 * dialog (sending the run to the background) or leaving the page never loses its end: the store settles
 * it into the dialog's view and, when no dialog is mounted, into an outcome the sidebar shows.
 */
export class RunStore {
  private snapshot: RunSnapshot = { session: null, reopen: null };
  private readonly listeners = new Set<() => void>();
  private running: Running | null = null;
  /** The dialogs mounted: a step that ends with none is a background step. */
  private mounted = 0;

  constructor(private readonly source: RunSource) {}

  /** Subscribes to the changes of the snapshot; returns the unsubscribe function (the shape `useSyncExternalStore` takes). */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** The current snapshot, the same object until something changes. */
  getSnapshot = (): RunSnapshot => this.snapshot;

  /** The current run, null when nothing is kept. */
  getSession(): RunSession | null {
    return this.snapshot.session;
  }

  /**
   * Called by the page's button before it opens an action's dialog: whatever an earlier run left (a report,
   * a pending outcome) is dropped, so the dialog starts afresh, and a step still going is kept, so the
   * dialog of its action follows it.
   */
  begin(): void {
    const { session } = this.snapshot;
    if (session && !session.step) this.setSession(null);
  }

  /**
   * Registers a mounted dialog; returns what unregisters it. A step that ends with no dialog mounted is
   * kept as an {@link RunOutcome}; a session left idle when its last dialog goes is dropped (after the
   * current task, so a dialog that React unmounts and mounts again keeps it).
   */
  attach(): () => void {
    this.mounted += 1;
    return () => {
      this.mounted -= 1;
      queueMicrotask(() => {
        const { session } = this.snapshot;
        if (this.mounted === 0 && session && !session.step && !session.outcome) this.setSession(null);
      });
    };
  }

  /**
   * Writes the dialog's view (a patch merged into it, or a function of the current one). `initial` is the
   * view of a session that doesn't exist yet or hasn't written one; a session of another action that
   * isn't running is replaced, and nothing is written while another action runs.
   */
  setView<V>(action: RunAction, initial: V, update: Partial<V> | ((view: V) => V)): void {
    const session = this.ensure(action, initial);
    if (!session) return;
    const view = (session.view ?? initial) as V;
    const next = typeof update === 'function' ? (update as (view: V) => V)(view) : { ...view, ...update };
    this.setSession({ ...session, view: next });
  }

  /**
   * Runs `task` as a step of `action`: its progress is taken as the step's own (the channel also carries the
   * other runs), and when it ends `options.settle` turns its answer into the dialog's view and, with no dialog
   * mounted, into the outcome the sidebar shows. Resolves once that is done; never rejects. Does nothing
   * when another step runs.
   */
  async start<T, V>(action: RunAction, initial: V, task: () => Promise<T>, options: StartOptions<T, V>): Promise<void> {
    const session = this.ensure(action, initial);
    if (!session || session.step || this.running) return;

    const resync = options.resync ?? false;
    const library = this.source.library;
    const run: Running = {
      cancel: options.cancel ?? (() => (resync ? library.cancelResync() : library.cancelRun())),
      stopped: false,
      unsubscribe: () => undefined,
    };
    this.running = run;
    run.unsubscribe = library.onScanProgress((progress) => {
      const step = this.snapshot.session?.step;
      if (this.running !== run || !step || Boolean(progress.step) !== resync) return;
      this.setStep({ ...step, progress: progress.phase === 'done' ? null : progress });
    });
    this.setSession({
      ...session,
      step: { label: options.label, resync, progress: options.progress ?? null, stopping: false },
      outcome: null,
    });

    let result: TaskResult<T>;
    try {
      result = { ok: true, value: await task() };
    } catch {
      result = { ok: false };
    }
    run.unsubscribe();
    // Forgotten (see `reset()`) while it ran: nobody is left to settle it for.
    if (this.running !== run) return;
    this.running = null;

    const current = this.snapshot.session;
    if (!current || current.action !== action) return;
    const view = (current.view ?? initial) as V;
    let settled: Settled<V>;
    try {
      settled = options.settle(result, view, { stopped: run.stopped });
    } catch {
      settled = { view, outcome: { status: 'failed', message: '' } };
    }
    this.setSession({ ...current, view: settled.view, step: null, outcome: this.mounted === 0 ? settled.outcome : null });
  }

  /**
   * Asks the step running to stop (it stops before its next item and the task resolves with what was done).
   * If the main process says nothing was running, the step is shown running again until its answer arrives.
   */
  stop(): void {
    const run = this.running;
    const step = this.snapshot.session?.step;
    if (!run || !step || step.stopping) return;
    run.stopped = true;
    this.setStep({ ...step, stopping: true });
    void run
      .cancel()
      .catch(() => false)
      .then((stopped) => {
        const now = this.snapshot.session?.step;
        if (stopped || this.running !== run || !now) return;
        run.stopped = false;
        this.setStep({ ...now, stopping: false });
      });
  }

  /**
   * Asks the Organisation page to open the dialog of the run kept (the sidebar's click): the outcome is
   * consumed, since the dialog shows it. Resolves false when there is nothing to reopen.
   */
  reopen(): boolean {
    const { session } = this.snapshot;
    if (!session || (!session.step && !session.outcome)) return false;
    this.snapshot = { session: { ...session, outcome: null }, reopen: session.action };
    this.emit();
    return true;
  }

  /** The Organisation page took the {@link RunSnapshot.reopen} request. */
  acknowledgeReopen(): void {
    if (this.snapshot.reopen === null) return;
    this.snapshot = { ...this.snapshot, reopen: null };
    this.emit();
  }

  /** Drops the run kept after its end (the sidebar's cross, or another run starting); a step running is left alone. */
  dismiss(): void {
    const { session, reopen } = this.snapshot;
    const drop = session !== null && !session.step;
    if (!drop && reopen === null) return;
    this.snapshot = { session: drop ? null : session, reopen: null };
    this.emit();
  }

  /** Forgets everything, the step running included (its end is then ignored). For the tests. */
  reset(): void {
    this.running?.unsubscribe();
    this.running = null;
    this.mounted = 0;
    this.snapshot = { session: null, reopen: null };
    this.emit();
  }

  /** The session of `action`, created from `initial` when there is none; null while another action's step runs. */
  private ensure<V>(action: RunAction, initial: V): RunSession | null {
    const { session } = this.snapshot;
    if (session?.action === action) return session;
    if (session?.step) return null;
    const created: RunSession = { action, view: initial, step: null, outcome: null };
    this.setSession(created);
    return created;
  }

  private setStep(step: RunStep): void {
    const { session } = this.snapshot;
    if (session) this.setSession({ ...session, step });
  }

  private setSession(session: RunSession | null): void {
    this.snapshot = { ...this.snapshot, session };
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
