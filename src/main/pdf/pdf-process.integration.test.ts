import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyLanguage } from '../../shared/i18n';
import { buildPdf, hostileObjectStreamPdf, realJpeg, scanPage, type TestPage } from '../test-pdf';
import { createPdfJobs, createPdfRunner, type PdfJobs, type PdfProcess } from './pdf-runner';
import type { PdfJobOutbound } from './protocol';

// The real thing, apart from Electron: the PDF job bundled as it is for the app and run in a forked Node process, the
// runner and its jobs unchanged. What differs from the app is how the process is started and how its memory is told.

beforeAll(() => applyLanguage('fr'));

/** Where the test's bundle and files go. */
let folder: string;
let bundle: string;
/** The processes started by the test in progress. */
let children: ChildProcess[] = [];

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-process-'));
  await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      ssr: fileURLToPath(new URL('./node-process.fixture.ts', import.meta.url)),
      outDir: join(folder, 'bundle'),
      emptyOutDir: true,
      minify: false,
      rollupOptions: { output: { format: 'cjs', entryFileNames: 'node-process.cjs' } },
    },
    // Bundled like the app's `pdf-process.cjs`: `pdf-lib` and the rest come with it.
    ssr: { noExternal: true },
  });
  bundle = join(folder, 'bundle', 'node-process.cjs');
}, 120_000);

afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children = [];
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** A forked Node child standing for the `utilityProcess`; `memory` tells how much it holds, as the app's `getAppMetrics()` does. */
function forkedProcess(memory: (startedAt: number) => number | null = () => null): PdfProcess {
  const child = fork(bundle, [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  children.push(child);
  const startedAt = Date.now();
  return {
    post: (message) => child.send(message),
    onMessage: (listener) => {
      child.on('message', (message) => listener(message as PdfJobOutbound));
    },
    onExit: (listener) => {
      child.once('exit', () => listener());
    },
    kill: () => {
      child.kill('SIGKILL');
    },
    memoryBytes: () => memory(startedAt),
  };
}

/** Whether the process is gone. */
const isGone = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

describe('the PDF process, for real', () => {
  let work: string;
  let pdf: string;
  let cbz: string;
  let jobs: PdfJobs;

  const scanPages = (): TestPage[] => [1, 2, 3].map((seed): TestPage => ({ ...scanPage(), images: [{ data: realJpeg(60, 90, seed), width: 60, height: 90 }] }));

  beforeEach(async () => {
    work = await mkdtemp(join(folder, 'work-'));
    pdf = join(work, 'book.pdf');
    cbz = join(work, 'book.cbz');
    jobs = createPdfJobs(createPdfRunner(() => forkedProcess()));
  });

  it('analyses a scan, reports its progress and leaves no process behind', async () => {
    await writeFile(pdf, await buildPdf(scanPages()));
    const onProgress = vi.fn();

    expect(await jobs.analyzePdf(pdf, { onProgress })).toEqual({ status: 'convertible', pageCount: 3 });

    expect(onProgress).toHaveBeenLastCalledWith(3, 3);
    await vi.waitFor(() => expect(children.every(isGone)).toBe(true));
  });

  it('converts a scan into a CBZ and leaves only that beside the PDF', async () => {
    await writeFile(pdf, await buildPdf(scanPages()));

    expect(await jobs.convertPdf(pdf, cbz)).toEqual({ status: 'ok', pageCount: 3, fileCount: 3 });

    expect((await readdir(work)).sort()).toEqual(['book.cbz', 'book.pdf']);
  });

  it('answers a file that is not a PDF with the translated error', async () => {
    await writeFile(pdf, 'not a pdf at all');
    await expect(jobs.analyzePdf(pdf)).rejects.toThrow('Ce PDF n’a pas pu être lu.');
  });

  it('stops a run at once: the process is killed and a conversion leaves nothing behind', async () => {
    await writeFile(pdf, await buildPdf(scanPages()));
    const controller = new AbortController();

    const conversion = jobs.convertPdf(pdf, cbz, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);

    expect(await conversion).toEqual({ status: 'cancelled' });
    expect(children.every(isGone)).toBe(true);
    expect(await readdir(work)).toEqual(['book.pdf']);
  });

  describe('a small PDF whose object stream inflates to hundreds of megabytes', () => {
    // 400 MiB of inflated bytes in a file of a few hundred kilobytes: loading it costs about that much memory.
    let hostile: Uint8Array;
    beforeAll(async () => {
      hostile = await hostileObjectStreamPdf(400);
    }, 60_000);

    it('is a small file', () => {
      expect(hostile.length).toBeLessThan(1024 * 1024);
    });

    it('ends the run with a translated error when the process passes its memory limit, the caller and the files untouched', async () => {
      await writeFile(pdf, hostile);
      // The process "holds" more than the limit from 100 ms after it starts, while it is loading the document.
      const watched = createPdfJobs(
        createPdfRunner(() => forkedProcess((startedAt) => (Date.now() - startedAt > 100 ? 64 * 1024 ** 3 : 0)), { pollMs: 10 }),
      );
      const before = process.memoryUsage().rss;

      await expect(watched.convertPdf(pdf, cbz)).rejects.toThrow('bien plus de mémoire');

      expect(children.every(isGone)).toBe(true);
      expect(await readdir(work)).toEqual(['book.pdf']);
      // Whatever the process had allocated was its own.
      expect(process.memoryUsage().rss - before).toBeLessThan(150 * 1024 * 1024);
      // And the next run starts afresh.
      await writeFile(pdf, await buildPdf(scanPages()));
      expect(await jobs.analyzePdf(pdf)).toEqual({ status: 'convertible', pageCount: 3 });
    });

    it('is stopped at once by the user', async () => {
      await writeFile(pdf, hostile);
      const controller = new AbortController();

      const analysis = jobs.analyzePdf(pdf, { signal: controller.signal });
      setTimeout(() => controller.abort(), 20);

      expect(await analysis).toEqual({ status: 'cancelled' });
      expect(children.every(isGone)).toBe(true);
    });
  });
});
