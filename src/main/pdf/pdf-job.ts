/**
 * What the PDF process does with its one job: runs `analyzePdf()` or `convertPdfToCbz()` and reports progress.
 * Free of Electron, so the process's entry stays a few lines and this runs under Vitest.
 * @module
 */
import { errorText } from '../../shared/errors';
import { applyLanguage } from '../../shared/i18n';
import { analyzePdf, convertPdfToCbz } from '../services/pdf-converter';
import type { ScanContext } from '../services/pdf-scan';
import type { PdfJobOutbound, PdfJobRequest, PdfJobResponse } from './protocol';

/** Shortest time between two progress messages (the last one, when the job is done, always goes). */
export const PROGRESS_INTERVAL_MS = 100;

/**
 * Runs `request` and sends its progress, at most every {@link PROGRESS_INTERVAL_MS}, through `send`; resolves with the
 * answer (it doesn't send it), a failure being an `ok: false` answer with the message translated in the request's language.
 * The job is stopped by killing the process (see `pdf-runner.ts`), never by a signal: the scan's own stop check is not used here.
 */
export async function runPdfJob(
  request: PdfJobRequest,
  send: (message: PdfJobOutbound) => void,
  now: () => number = Date.now,
): Promise<PdfJobResponse> {
  let last = Number.NEGATIVE_INFINITY;
  const context: ScanContext = {
    signal: new AbortController().signal,
    progress(processed, total) {
      const time = now();
      if (processed < total && time - last < PROGRESS_INTERVAL_MS) return;
      last = time;
      send({ type: 'progress', processed, total });
    },
  };
  try {
    applyLanguage(request.language);
    const result = request.method === 'analyzePdf' ? await analyzePdf(request.args[0], context) : await convertPdfToCbz(request.args[0], request.args[1], context);
    return { type: 'response', ok: true, result };
  } catch (error) {
    return { type: 'response', ok: false, message: errorText(error) };
  }
}
