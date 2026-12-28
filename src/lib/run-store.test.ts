import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScanProgress } from '@/shared/library';
import { RunStore, settleFailed, type RunSource, type Settled, type TaskResult } from './run-store';

interface View {
  value: string;
  error: string | null;
}
const INITIAL: View = { value: 'initial', error: null };

const progress = (processed: number, extra: Partial<ScanProgress> = {}): ScanProgress => ({
  phase: 'importing',
  processed,
  total: 10,
  currentFile: `/lib/${processed}.cbz`,
  ...extra,
});
const step = { index: 1, count: 3, name: 'scan' as const, folder: '/lib' };

/** A fake of the main process: `push` sends a progress to the store's listeners. */
function source() {
  const listeners = new Set<(p: ScanProgress) => void>();
  const library = {
    onScanProgress: vi.fn((listener: (p: ScanProgress) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    cancelRun: vi.fn(async () => true),
    cancelResync: vi.fn(async () => true),
  };
  return { library, listeners, push: (p: ScanProgress) => [...listeners].forEach((l) => l(p)) } satisfies RunSource & Record<string, unknown>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Settle = (result: TaskResult<string>, view: View, context: { stopped: boolean }) => Settled<View>;

const settleDone: Settle = (result, view) =>
  result.ok
    ? { view: { ...view, value: 'done' }, outcome: { status: 'done', message: 'All done' } }
    : settleFailed(view, 'It failed');

let fake: ReturnType<typeof source>;
let store: RunStore;
beforeEach(() => {
  fake = source();
  store = new RunStore(fake);
});

describe('RunStore', () => {
  it('runs a step: its progress, then its end settled into the view', async () => {
    const task = deferred<string>();
    const running = store.start('organizeAll', INITIAL, () => task.promise, { label: 'Organizing…', settle: settleDone });

    expect(store.getSession()).toMatchObject({
      action: 'organizeAll',
      view: INITIAL,
      step: { label: 'Organizing…', progress: null, stopping: false },
    });
    fake.push(progress(3));
    expect(store.getSession()?.step?.progress?.processed).toBe(3);

    task.resolve('x');
    await running;
    expect(store.getSession()).toMatchObject({ view: { value: 'done' }, step: null });
    // The listener is gone with the step.
    expect(fake.listeners.size).toBe(0);
  });

  it('only takes the progress that is its own: a resynchronization carries a step, the others do not', async () => {
    const plain = deferred<string>();
    const first = store.start('cleanup', INITIAL, () => plain.promise, { label: 'a', settle: settleDone });
    fake.push(progress(1, { step }));
    expect(store.getSession()?.step?.progress).toBeNull();
    fake.push(progress(2));
    expect(store.getSession()?.step?.progress?.processed).toBe(2);
    fake.push(progress(0, { phase: 'done' }));
    expect(store.getSession()?.step?.progress).toBeNull();
    plain.resolve('x');
    await first;

    const resync = deferred<string>();
    const second = store.start('resync', INITIAL, () => resync.promise, { label: 'b', resync: true, settle: settleDone });
    fake.push(progress(5));
    expect(store.getSession()?.step?.progress).toBeNull();
    fake.push(progress(6, { step }));
    expect(store.getSession()?.step?.progress?.processed).toBe(6);
    resync.resolve('x');
    await second;
  });

  it('starts from the progress it is given (a run already going)', async () => {
    const task = deferred<string>();
    const running = store.start('resync', INITIAL, () => task.promise, {
      label: 'a',
      resync: true,
      progress: progress(4, { step }),
      settle: settleDone,
    });
    expect(store.getSession()?.step?.progress?.processed).toBe(4);
    task.resolve('x');
    await running;
  });

  it('keeps an outcome only when the step ends with no dialog mounted', async () => {
    const foreground = deferred<string>();
    const detach = store.attach();
    const first = store.start('convertCbr', INITIAL, () => foreground.promise, { label: 'a', settle: settleDone });
    foreground.resolve('x');
    await first;
    expect(store.getSession()?.outcome).toBeNull();
    expect(store.getSession()?.view).toMatchObject({ value: 'done' });

    // The dialog goes away while a new step runs: it is a background step.
    store.begin();
    const background = deferred<string>();
    const second = store.start('convertCbr', INITIAL, () => background.promise, { label: 'a', settle: settleDone });
    detach();
    background.resolve('x');
    await second;
    expect(store.getSession()).toMatchObject({
      step: null,
      view: { value: 'done' },
      outcome: { status: 'done', message: 'All done' },
    });
  });

  it('settles a rejected task as a failure, and a throwing settle too', async () => {
    const task = deferred<string>();
    const first = store.start('cleanup', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
    task.reject(new Error('boom'));
    await first;
    expect(store.getSession()).toMatchObject({
      step: null,
      view: { error: 'It failed' },
      outcome: { status: 'failed', message: 'It failed' },
    });

    store.begin();
    await store.start('cleanup', INITIAL, async () => 'x', {
      label: 'a',
      settle: () => {
        throw new Error('bug');
      },
    });
    expect(store.getSession()).toMatchObject({ step: null, view: INITIAL, outcome: { status: 'failed' } });
  });

  it('chains steps of one action over the same view (a check, then a run)', async () => {
    await store.start('convertDeflate64', INITIAL, async () => 'x', {
      label: 'Checking',
      settle: (_result, view) => ({ view: { ...view, value: 'found 3' }, outcome: { status: 'review', message: '3 found' } }),
    });
    expect(store.getSession()).toMatchObject({ view: { value: 'found 3' }, outcome: { status: 'review' } });

    await store.start('convertDeflate64', INITIAL, async () => 'x', {
      label: 'Converting',
      settle: (_result, view) => ({ view: { ...view, value: `${view.value}, converted` }, outcome: { status: 'done', message: 'ok' } }),
    });
    expect(store.getSession()).toMatchObject({ view: { value: 'found 3, converted' }, outcome: { status: 'done' } });
  });

  it('refuses a step while another one runs, whatever the action', async () => {
    const task = deferred<string>();
    const first = store.start('organizeAll', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
    const other = vi.fn(async () => 'x');
    await store.start('cleanup', INITIAL, other, { label: 'b', settle: settleDone });
    await store.start('organizeAll', INITIAL, other, { label: 'b', settle: settleDone });
    expect(other).not.toHaveBeenCalled();
    store.setView('cleanup', INITIAL, { value: 'ignored' });
    expect(store.getSession()).toMatchObject({ action: 'organizeAll', view: INITIAL });
    task.resolve('x');
    await first;
  });

  describe('stop', () => {
    it('asks the main process through cancelRun, or cancelResync for a resynchronization, and tells the settlement', async () => {
      const task = deferred<string>();
      const settle = vi.fn<Settle>(settleDone);
      const running = store.start('organizeAll', INITIAL, () => task.promise, { label: 'a', settle });
      store.stop();
      expect(store.getSession()?.step?.stopping).toBe(true);
      expect(fake.library.cancelRun).toHaveBeenCalledTimes(1);
      store.stop();
      expect(fake.library.cancelRun).toHaveBeenCalledTimes(1);
      task.resolve('x');
      await running;
      expect(settle).toHaveBeenCalledWith({ ok: true, value: 'x' }, INITIAL, { stopped: true });

      store.begin();
      const resync = deferred<string>();
      const second = store.start('resync', INITIAL, () => resync.promise, { label: 'a', resync: true, settle: settleDone });
      store.stop();
      expect(fake.library.cancelResync).toHaveBeenCalledTimes(1);
      resync.resolve('x');
      await second;
    });

    it("uses the action's own cancel when given", async () => {
      const cancel = vi.fn(async () => true);
      const task = deferred<string>();
      const running = store.start('cleanup', INITIAL, () => task.promise, { label: 'a', cancel, settle: settleDone });
      store.stop();
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fake.library.cancelRun).not.toHaveBeenCalled();
      task.resolve('x');
      await running;
    });

    it('shows the step running again when nothing was there to stop', async () => {
      fake.library.cancelRun.mockResolvedValueOnce(false);
      const task = deferred<string>();
      const settle = vi.fn<Settle>(settleDone);
      const running = store.start('organizeAll', INITIAL, () => task.promise, { label: 'a', settle });
      store.stop();
      await vi.waitFor(() => expect(store.getSession()?.step?.stopping).toBe(false));
      task.resolve('x');
      await running;
      expect(settle).toHaveBeenCalledWith(expect.anything(), INITIAL, { stopped: false });
    });
  });

  describe('what the sidebar does with it', () => {
    async function backgroundOutcome() {
      const task = deferred<string>();
      const running = store.start('duplicates', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
      task.resolve('x');
      await running;
    }

    it('reopens the run: the outcome is consumed and the page is asked for the dialog, once', async () => {
      await backgroundOutcome();
      expect(store.getSession()?.outcome).not.toBeNull();
      expect(store.reopen()).toBe(true);
      expect(store.getSnapshot()).toMatchObject({ reopen: 'duplicates', session: { outcome: null, view: { value: 'done' } } });
      store.acknowledgeReopen();
      expect(store.getSnapshot().reopen).toBeNull();
      expect(store.getSession()?.view).toMatchObject({ value: 'done' });
    });

    it('has nothing to reopen without a step or an outcome', () => {
      expect(store.reopen()).toBe(false);
    });

    it('dismisses an outcome, but never a step running', async () => {
      await backgroundOutcome();
      store.dismiss();
      expect(store.getSession()).toBeNull();

      const task = deferred<string>();
      const running = store.start('duplicates', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
      store.dismiss();
      expect(store.getSession()?.step).not.toBeNull();
      task.resolve('x');
      await running;
    });

    it('begin() drops what a run left, so a new run replaces a pending outcome, and keeps a step running', async () => {
      await backgroundOutcome();
      store.begin();
      expect(store.getSession()).toBeNull();

      const task = deferred<string>();
      const running = store.start('duplicates', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
      store.begin();
      expect(store.getSession()?.step).not.toBeNull();
      task.resolve('x');
      await running;
    });

    it('replaces the session of another action that is idle', async () => {
      await backgroundOutcome();
      store.setView('cleanup', INITIAL, { value: 'mine' });
      expect(store.getSession()).toMatchObject({ action: 'cleanup', view: { value: 'mine' }, outcome: null });
    });
  });

  describe('dialogs', () => {
    it('writes the view from its initial value, as a patch or a function', () => {
      store.setView('organizeAll', INITIAL, { value: 'a' });
      expect(store.getSession()?.view).toEqual({ value: 'a', error: null });
      store.setView<View>('organizeAll', INITIAL, (view) => ({ ...view, value: `${view.value}b` }));
      expect(store.getSession()?.view).toEqual({ value: 'ab', error: null });
    });

    it('drops an idle session once its last dialog is gone, but not when React unmounts and mounts one again at once', async () => {
      const detach = store.attach();
      store.setView('organizeAll', INITIAL, { value: 'a' });
      detach();
      const again = store.attach();
      await Promise.resolve();
      expect(store.getSession()).not.toBeNull();

      again();
      await Promise.resolve();
      expect(store.getSession()).toBeNull();
    });

    it('keeps a session with a step or an outcome when its dialog goes', async () => {
      const detach = store.attach();
      const task = deferred<string>();
      const running = store.start('organizeAll', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
      detach();
      await Promise.resolve();
      expect(store.getSession()?.step).not.toBeNull();
      task.resolve('x');
      await running;
      await Promise.resolve();
      expect(store.getSession()?.outcome?.status).toBe('done');
    });
  });

  it('notifies its subscribers, with a new snapshot each time', () => {
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const before = store.getSnapshot();
    store.setView('organizeAll', INITIAL, { value: 'a' });
    expect(listener).toHaveBeenCalled();
    expect(store.getSnapshot()).not.toBe(before);
    unsubscribe();
    listener.mockClear();
    store.setView('organizeAll', INITIAL, { value: 'b' });
    expect(listener).not.toHaveBeenCalled();
  });

  it('forgets everything on reset, the end of a step still running included', async () => {
    const task = deferred<string>();
    const running = store.start('organizeAll', INITIAL, () => task.promise, { label: 'a', settle: settleDone });
    store.reset();
    expect(store.getSession()).toBeNull();
    expect(fake.listeners.size).toBe(0);
    task.resolve('x');
    await running;
    expect(store.getSession()).toBeNull();
  });
});
