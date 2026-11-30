import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyLanguage } from '../../shared/i18n';
import {
  createPdfJobs,
  createPdfRunner,
  PDF_MEMORY_BASE_BYTES,
  pdfMemoryLimit,
  type PdfJobs,
  type PdfProcess,
  type PdfRunner,
} from './pdf-runner';
import type { PdfJobOutbound, PdfJobRequest } from './protocol';

beforeAll(() => applyLanguage('fr'));

/** A PDF process the test drives: what it answers, how much memory it holds, when it dies. */
class FakeProcess implements PdfProcess {
  readonly received: PdfJobRequest[] = [];
  killed = false;
  memory: number | null = 0;
  /** Whether `kill()` makes the process report its exit (a real one does, a moment later). */
  exitOnKill = true;
  private listener: (message: PdfJobOutbound) => void = () => undefined;
  private exit: () => void = () => undefined;

  post(message: PdfJobRequest): void {
    this.received.push(message);
  }
  onMessage(listener: (message: PdfJobOutbound) => void): void {
    this.listener = listener;
  }
  onExit(listener: () => void): void {
    this.exit = listener;
  }
  kill(): void {
    this.killed = true;
    if (this.exitOnKill) queueMicrotask(() => this.exit());
  }
  memoryBytes(): number | null {
    return this.memory;
  }
  send(message: PdfJobOutbound): void {
    this.listener(message);
  }
  die(): void {
    this.exit();
  }
}

const request: PdfJobRequest = { type: 'job', method: 'analyzePdf', args: ['/book.pdf'], language: 'fr' };
const GIB = 1024 ** 3;

describe('pdfMemoryLimit', () => {
  it('is the base for any file plus three times the file', () => {
    expect(pdfMemoryLimit(0)).toBe(PDF_MEMORY_BASE_BYTES);
    expect(pdfMemoryLimit(100 * 1024 * 1024)).toBe(PDF_MEMORY_BASE_BYTES + 300 * 1024 * 1024);
    expect(pdfMemoryLimit(-5)).toBe(PDF_MEMORY_BASE_BYTES);
  });
});

describe('createPdfRunner', () => {
  let child: FakeProcess;
  let runner: PdfRunner;
  let spawn: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    child = new FakeProcess();
    spawn = vi.fn(() => child);
    runner = createPdfRunner(spawn as () => PdfProcess, { pollMs: 10, exitWaitMs: 1000 });
  });

  afterEach(() => vi.useRealTimers());

  it('gives the process its job, forwards its progress, resolves with its answer and ends it', async () => {
    const onProgress = vi.fn();
    const run = runner.run(request, { memoryLimit: GIB, onProgress });

    expect(child.received).toEqual([request]);
    child.send({ type: 'progress', processed: 1, total: 3 });
    child.send({ type: 'progress', processed: 3, total: 3 });
    child.send({ type: 'response', ok: true, result: { status: 'convertible', pageCount: 3 } });

    await expect(run).resolves.toEqual({ status: 'done', result: { status: 'convertible', pageCount: 3 } });
    expect(onProgress.mock.calls).toEqual([[1, 3], [3, 3]]);
    expect(child.killed).toBe(true);
  });

  it('does not run the leftover cleanup after an answer', async () => {
    const afterKill = vi.fn(async () => undefined);
    const run = runner.run(request, { memoryLimit: GIB, afterKill });
    child.send({ type: 'response', ok: true, result: {} });
    await run;
    expect(afterKill).not.toHaveBeenCalled();
  });

  it("rejects with the process's own message when the job fails, and ignores what comes after", async () => {
    const onProgress = vi.fn();
    const run = runner.run(request, { memoryLimit: GIB, onProgress });
    child.send({ type: 'response', ok: false, message: 'Ce PDF n’a pas pu être lu.' });
    child.send({ type: 'progress', processed: 2, total: 3 });

    await expect(run).rejects.toThrow('Ce PDF n’a pas pu être lu.');
    expect(onProgress).not.toHaveBeenCalled();
    expect(child.killed).toBe(true);
  });

  describe('a stop', () => {
    it('kills the process at once, removes its leftovers once it is gone, then resolves cancelled', async () => {
      const order: string[] = [];
      child.exitOnKill = false;
      const controller = new AbortController();
      const run = runner.run(request, {
        memoryLimit: GIB,
        signal: controller.signal,
        afterKill: async () => void order.push('cleanup'),
      });

      controller.abort();
      // Killed in the abort event itself, not after a delay.
      expect(child.killed).toBe(true);
      void run.then(() => order.push('settled'));
      await Promise.resolve();
      expect(order).toEqual([]);

      order.push('exit');
      child.die();
      await expect(run).resolves.toEqual({ status: 'cancelled' });
      expect(order).toEqual(['exit', 'cleanup', 'settled']);
    });

    it('does not even start a process when the signal is already aborted', async () => {
      await expect(runner.run(request, { memoryLimit: GIB, signal: AbortSignal.abort() })).resolves.toEqual({ status: 'cancelled' });
      expect(spawn).not.toHaveBeenCalled();
    });

    it('cleans up even when the process is never reported gone', async () => {
      vi.useFakeTimers();
      child.exitOnKill = false;
      const afterKill = vi.fn(async () => undefined);
      const controller = new AbortController();
      const run = runner.run(request, { memoryLimit: GIB, signal: controller.signal, afterKill });

      controller.abort();
      await vi.advanceTimersByTimeAsync(999);
      expect(afterKill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      await expect(run).resolves.toEqual({ status: 'cancelled' });
      expect(afterKill).toHaveBeenCalledOnce();
    });

    it('ignores an answer that arrives after it', async () => {
      const controller = new AbortController();
      const run = runner.run(request, { memoryLimit: GIB, signal: controller.signal });
      controller.abort();
      child.send({ type: 'response', ok: true, result: {} });
      await expect(run).resolves.toEqual({ status: 'cancelled' });
    });
  });

  describe('the memory limit', () => {
    it('kills a process that holds more, and rejects with the translated message after its leftovers are removed', async () => {
      vi.useFakeTimers();
      const afterKill = vi.fn(async () => undefined);
      const run = runner.run(request, { memoryLimit: GIB, afterKill });
      const failure = expect(run).rejects.toThrow('bien plus de mémoire');

      child.memory = GIB;
      await vi.advanceTimersByTimeAsync(50);
      expect(child.killed).toBe(false);
      child.memory = GIB + 1;
      await vi.advanceTimersByTimeAsync(10);

      await failure;
      expect(child.killed).toBe(true);
      expect(afterKill).toHaveBeenCalledOnce();
    });

    it('goes on when the memory can not be told', async () => {
      vi.useFakeTimers();
      child.memory = null;
      const run = runner.run(request, { memoryLimit: 1 });
      await vi.advanceTimersByTimeAsync(100);
      expect(child.killed).toBe(false);
      child.send({ type: 'response', ok: true, result: 1 });
      await expect(run).resolves.toEqual({ status: 'done', result: 1 });
    });

    it('stops looking once the run is over', async () => {
      vi.useFakeTimers();
      const run = runner.run(request, { memoryLimit: GIB });
      child.send({ type: 'response', ok: true, result: 1 });
      await run;
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('a process that does not answer', () => {
    it('rejects when it dies first (a crash, an out-of-memory kill), after its leftovers are removed', async () => {
      const afterKill = vi.fn(async () => undefined);
      const run = runner.run(request, { memoryLimit: GIB, afterKill });
      child.die();

      await expect(run).rejects.toThrow('s’est arrêté de façon inattendue');
      expect(afterKill).toHaveBeenCalledOnce();
    });

    it('rejects when it can not be started', async () => {
      spawn.mockImplementation(() => {
        throw new Error('no such file: pdf-process.cjs');
      });
      await expect(runner.run(request, { memoryLimit: GIB })).rejects.toThrow('s’est arrêté de façon inattendue');
    });

    it('still ends the run when the cleanup throws', async () => {
      const run = runner.run(request, {
        memoryLimit: GIB,
        afterKill: async () => {
          throw new Error('busy');
        },
      });
      child.die();
      await expect(run).rejects.toThrow('s’est arrêté');
    });
  });

  it('starts a process for each run', async () => {
    const first = runner.run(request, { memoryLimit: GIB });
    child.send({ type: 'response', ok: true, result: 1 });
    await first;
    child = new FakeProcess();
    const second = runner.run(request, { memoryLimit: GIB });
    child.send({ type: 'response', ok: true, result: 2 });
    await expect(second).resolves.toMatchObject({ result: 2 });
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});

describe('createPdfJobs', () => {
  let folder: string;
  let run: ReturnType<typeof vi.fn>;
  let jobs: PdfJobs;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-jobs-'));
    run = vi.fn();
    jobs = createPdfJobs({ run } as unknown as PdfRunner);
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it('asks for an analysis in the current language, with the memory its file allows', async () => {
    const pdf = join(folder, 'book.pdf');
    await writeFile(pdf, Buffer.alloc(2048));
    run.mockResolvedValue({ status: 'done', result: { status: 'convertible', pageCount: 2 } });
    const signal = new AbortController().signal;

    expect(await jobs.analyzePdf(pdf, { signal })).toEqual({ status: 'convertible', pageCount: 2 });

    expect(run).toHaveBeenCalledWith(
      { type: 'job', method: 'analyzePdf', args: [pdf], language: 'fr' },
      expect.objectContaining({ signal, memoryLimit: pdfMemoryLimit(2048) }),
    );
  });

  it('passes a stop on as it is', async () => {
    run.mockResolvedValue({ status: 'cancelled' });
    expect(await jobs.analyzePdf(join(folder, 'missing.pdf'))).toEqual({ status: 'cancelled' });
    expect(await jobs.convertPdf(join(folder, 'missing.pdf'), join(folder, 'a.cbz'))).toEqual({ status: 'cancelled' });
    // A file that can't be measured gets the base limit: the process says what is wrong with it.
    expect(run.mock.calls[0]![1]).toMatchObject({ memoryLimit: PDF_MEMORY_BASE_BYTES });
  });

  it('removes the temporary file of a conversion that was killed, and only that one', async () => {
    const cbz = join(folder, 'book.cbz');
    await writeFile(`${cbz}.converting.tmp`, 'half');
    await writeFile(join(folder, 'book.pdf'), 'pdf');
    run.mockImplementation(async (_request, { afterKill }) => {
      await afterKill();
      return { status: 'cancelled' };
    });

    expect(await jobs.convertPdf(join(folder, 'book.pdf'), cbz)).toEqual({ status: 'cancelled' });
    expect(await readdir(folder)).toEqual(['book.pdf']);
  });
});
