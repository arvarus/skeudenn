/**
 * Main-process side of the PDF process: runs one analysis or conversion in a process of its own (ADR 0035) and ends
 * it when asked to stop, when it grows past its memory limit or when the job is done. Free of Electron (the main
 * process passes the function that starts the process), so it runs under Vitest.
 * @module
 */
import { stat } from 'node:fs/promises';

import { currentLanguage, t } from '../../shared/i18n';
import type { PdfAnalysis, PdfConversion } from '../services/pdf-converter';
import { logDebug } from '../logging/debug-log';
import { removeWithRetry } from '../services/retry-remove';
import { convertingTemporaryPath, type PdfJobOutbound, type PdfJobRequest } from './protocol';

/** A running PDF process, as the runner sees it: Electron's `utilityProcess` in the app, a forked child in tests. */
export interface PdfProcess {
  /** Sends the job to the process. */
  post(message: PdfJobRequest): void;
  /** Registers the receiver of the process's progress and answer (once, right after spawning). */
  onMessage(listener: (message: PdfJobOutbound) => void): void;
  /** Registers what runs when the process is gone, ended, crashed or killed (once, right after spawning). */
  onExit(listener: () => void): void;
  /** Ends the process at once. */
  kill(): void;
  /** The memory the process holds right now, in bytes; null when it can't be told (not started yet, already gone). */
  memoryBytes(): number | null;
}

/** How a run (`PdfJobs.analyzePdf()`, `convertPdf()`) is followed and stopped. */
export interface StreamedCallOptions {
  /** Aborted to stop the call at once: the process is killed, nothing is left behind, and the call resolves `cancelled`. */
  signal?: AbortSignal;
  /** Called with the pages done and the total as the process reports them. */
  onProgress?: (processed: number, total: number) => void;
}

/** What a run came to: the process's answer, or a stop asked by the caller. */
export type PdfRunOutcome = { status: 'done'; result: unknown } | { status: 'cancelled' };

/** What `PdfRunner.run()` is told about one run beyond the job. */
export interface PdfRunOptions extends StreamedCallOptions {
  /** Most memory the process may hold, in bytes: it is killed when it holds more. */
  memoryLimit: number;
  /** Runs once the process is gone, when it was killed or died (not after an answer): removes what it may have left behind. */
  afterKill?: () => Promise<void>;
}

/** Runs PDF jobs, each in a process of its own. */
export interface PdfRunner {
  /**
   * Starts a process for `request` and waits for its answer. Resolves `cancelled` when `options.signal` aborts (the
   * process is killed at once, then `afterKill` runs). Rejects with a translated message when the process answers a
   * failure, holds more than `memoryLimit`, can't start or dies without answering (the last three after `afterKill`).
   */
  run(request: PdfJobRequest, options: PdfRunOptions): Promise<PdfRunOutcome>;
}

/** How often the memory of the process is looked at, ms. A booby-trapped PDF can ask for a gigabyte in a second. */
const MEMORY_POLL_MS = 50;

/** How long a killed process may take to be reported gone before its leftovers are removed anyway, ms. */
const EXIT_WAIT_MS = 5_000;

/** Memory any PDF job may hold whatever the file: what the process itself takes and the working buffers of a normal scan. */
export const PDF_MEMORY_BASE_BYTES = 1024 * 1024 * 1024;

/** The file is held whole, `pdf-lib` copies its streams while loading (about twice) and the page tree and images add up: three times the file, on top of the base. */
export const PDF_MEMORY_PER_FILE_BYTE = 3;

/** The most memory the process may hold to read a PDF of `fileSize` bytes: {@link PDF_MEMORY_BASE_BYTES} plus {@link PDF_MEMORY_PER_FILE_BYTE} times the file. */
export function pdfMemoryLimit(fileSize: number): number {
  return PDF_MEMORY_BASE_BYTES + PDF_MEMORY_PER_FILE_BYTE * Math.max(0, fileSize);
}

/** Builds the runner around `spawn`, which starts a PDF process. */
export function createPdfRunner(
  spawn: () => PdfProcess,
  { pollMs = MEMORY_POLL_MS, exitWaitMs = EXIT_WAIT_MS }: { pollMs?: number; exitWaitMs?: number } = {},
): PdfRunner {
  return {
    run(request, { signal, onProgress, memoryLimit, afterKill }) {
      if (signal?.aborted) return Promise.resolve({ status: 'cancelled' });
      return new Promise<PdfRunOutcome>((resolve, reject) => {
        let child: PdfProcess;
        try {
          child = spawn();
        } catch (error) {
          logDebug('error', 'pdf', `${request.method} ${request.args[0]}: process not started: ${String(error)}`);
          reject(new Error(t('errors:pdfConversion.processFailed')));
          return;
        }
        let settled = false;
        let gone: () => void = () => undefined;
        const exited = new Promise<void>((resolveExit) => {
          gone = resolveExit;
        });

        /**
         * Settles once and ends the process. When it was killed (a stop, the memory limit, a death) rather than
         * answered, `settle` waits until the process is gone and its leftovers are removed.
         */
        const end = (settle: () => void, killed: boolean): void => {
          if (settled) return;
          settled = true;
          clearInterval(timer);
          signal?.removeEventListener('abort', stop);
          child.kill();
          if (!killed) {
            settle();
            return;
          }
          const waited = new Promise<void>((resolveWait) => setTimeout(resolveWait, exitWaitMs).unref());
          void Promise.race([exited, waited])
            .then(() => afterKill?.())
            .catch(() => undefined)
            .then(settle);
        };
        const stop = () => end(() => resolve({ status: 'cancelled' }), true);
        const timer = setInterval(() => {
          const memory = child.memoryBytes();
          if (memory === null || memory <= memoryLimit || settled) return;
          logDebug('error', 'pdf', `${request.method} ${request.args[0]}: killed, ${memory} bytes held (limit ${memoryLimit})`);
          end(() => reject(new Error(t('errors:pdfConversion.memoryLimit'))), true);
        }, pollMs);

        child.onMessage((message) => {
          if (settled) return;
          if (message.type === 'progress') {
            onProgress?.(message.processed, message.total);
          } else if (message.ok) {
            end(() => resolve({ status: 'done', result: message.result }), false);
          } else {
            logDebug('warn', 'pdf', `${request.method} ${request.args[0]} failed: ${message.message}`);
            end(() => reject(new Error(message.message)), false);
          }
        });
        child.onExit(() => {
          gone();
          // Gone before answering: it crashed (an out-of-memory kill, a native fault).
          if (!settled) logDebug('error', 'pdf', `${request.method} ${request.args[0]}: process gone before answering`);
          end(() => reject(new Error(t('errors:pdfConversion.processFailed'))), true);
        });
        signal?.addEventListener('abort', stop, { once: true });
        child.post(request);
      });
    },
  };
}

/** What the conversion calls to read PDFs: the two calls the decoder process used to answer, now each in a process of its own. */
export interface PdfJobs {
  /** Says whether a PDF is a pure scan that can be copied page by page; see `analyzePdf()`. Progress and stop through `options`. */
  analyzePdf(pdfPath: string, options?: StreamedCallOptions): Promise<PdfAnalysis>;
  /** Writes a scanned PDF as a CBZ, checked before it appears; see `convertPdfToCbz()`. Progress and stop through `options`; a stop leaves no temporary file. */
  convertPdf(pdfPath: string, cbzPath: string, options?: StreamedCallOptions): Promise<PdfConversion>;
}

/** The PDF's size in bytes, 0 when it can't be read (the process then reports it). */
const sizeOf = (file: string) => stat(file).then((info) => info.size, () => 0);

/** The two calls of {@link PdfJobs} on top of `runner`: each in its own process, limited in memory by the size of the PDF. */
export function createPdfJobs(runner: PdfRunner): PdfJobs {
  return {
    async analyzePdf(pdfPath, options = {}) {
      const outcome = await runner.run(
        { type: 'job', method: 'analyzePdf', args: [pdfPath], language: currentLanguage() },
        { ...options, memoryLimit: pdfMemoryLimit(await sizeOf(pdfPath)) },
      );
      return outcome.status === 'cancelled' ? outcome : (outcome.result as PdfAnalysis);
    },
    async convertPdf(pdfPath, cbzPath, options = {}) {
      const outcome = await runner.run(
        { type: 'job', method: 'convertPdf', args: [pdfPath, cbzPath], language: currentLanguage() },
        {
          ...options,
          memoryLimit: pdfMemoryLimit(await sizeOf(pdfPath)),
          // A process killed mid-write couldn't remove its own temporary file.
          afterKill: async () => void (await removeWithRetry(convertingTemporaryPath(cbzPath))),
        },
      );
      return outcome.status === 'cancelled' ? outcome : (outcome.result as PdfConversion);
    },
  };
}
