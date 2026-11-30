import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { applyLanguage, currentLanguage } from '../../shared/i18n';
import { buildPdf, realJpeg, scanPage, type TestPage } from '../test-pdf';
import { PROGRESS_INTERVAL_MS, runPdfJob } from './pdf-job';
import type { PdfJobOutbound } from './protocol';

beforeAll(() => applyLanguage('fr'));

describe('runPdfJob', () => {
  let folder: string;
  let pdf: string;
  const pages = (): TestPage[] =>
    [1, 2, 3, 4].map((seed): TestPage => ({ ...scanPage(), images: [{ data: realJpeg(60, 90, seed), width: 60, height: 90 }] }));

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-job-'));
    pdf = join(folder, 'book.pdf');
    await writeFile(pdf, await buildPdf(pages()));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
    applyLanguage('fr');
  });

  it('analyses the PDF and sends the progress, at most every interval and the last one always', async () => {
    const sent: PdfJobOutbound[] = [];
    let time = 0;
    const answer = await runPdfJob(
      { type: 'job', method: 'analyzePdf', args: [pdf], language: 'fr' },
      (message) => sent.push(message),
      () => (time += PROGRESS_INTERVAL_MS / 4),
    );

    expect(answer).toEqual({ type: 'response', ok: true, result: { status: 'convertible', pageCount: 4 } });
    // Four pages, a quarter of the interval apart: the first is sent, the next ones held back, the last one always goes.
    expect(sent).toEqual([
      { type: 'progress', processed: 1, total: 4 },
      { type: 'progress', processed: 4, total: 4 },
    ]);
  });

  it('converts the PDF', async () => {
    const answer = await runPdfJob({ type: 'job', method: 'convertPdf', args: [pdf, join(folder, 'book.cbz')], language: 'fr' }, () => undefined);
    expect(answer).toEqual({ type: 'response', ok: true, result: { status: 'ok', pageCount: 4, fileCount: 4 } });
    expect((await readdir(folder)).sort()).toEqual(['book.cbz', 'book.pdf']);
  });

  it('answers a failure with its message in the language of the request', async () => {
    await writeFile(pdf, 'nothing like a PDF');
    const english = await runPdfJob({ type: 'job', method: 'analyzePdf', args: [pdf], language: 'en' }, () => undefined);
    expect(currentLanguage()).toBe('en');
    expect(english).toEqual({ type: 'response', ok: false, message: 'This PDF could not be read.' });
    const french = await runPdfJob({ type: 'job', method: 'analyzePdf', args: [pdf], language: 'fr' }, () => undefined);
    expect(french).toEqual({ type: 'response', ok: false, message: 'Ce PDF n’a pas pu être lu.' });
  });
});
