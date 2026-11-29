import StreamZip from 'node-stream-zip';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyLanguage } from '../../shared/i18n';
import { PDFDict, PDFName } from 'pdf-lib';
import { buildPdf, fakeJpeg, fullPageImage, paddedJpeg, realJpeg, scanPage, type TestPage } from '../test-pdf';
import { CbzArchive } from './cbz-archive';
import { analyzePdf, convertPdfToCbz, pageEntryName } from './pdf-converter';
import type { ScanContext } from './pdf-scan';

beforeAll(() => applyLanguage('fr'));

describe('pdf-converter', () => {
  let folder: string;
  let pdf: string;
  let cbz: string;
  const jpegs = [realJpeg(60, 90, 1), realJpeg(60, 90, 2), realJpeg(60, 90, 3)];

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-converter-'));
    pdf = join(folder, 'book.pdf');
    cbz = join(folder, 'book.cbz');
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const context = (change: Partial<ScanContext> = {}): ScanContext => ({
    signal: new AbortController().signal,
    progress: () => undefined,
    ...change,
  });

  const scanPages = (): TestPage[] =>
    jpegs.map((data): TestPage => ({ ...scanPage(), images: [{ data, width: 60, height: 90 }] }));

  async function writePdf(pages: TestPage[]): Promise<void> {
    await writeFile(pdf, await buildPdf(pages));
  }

  describe('analyzePdf', () => {
    it('says a pure scan is convertible, with its page count', async () => {
      await writePdf(scanPages());
      expect(await analyzePdf(pdf, context())).toEqual({ status: 'convertible', pageCount: 3 });
    });

    it('says how many pages are not scans', async () => {
      await writePdf([...scanPages(), { content: '0 0 5 5 re f' }, { content: 'BT (x) Tj ET' }]);
      expect(await analyzePdf(pdf, context())).toEqual({ status: 'unsupported', pageCount: 5, unsupportedPages: 2, unsupportedAtLeast: false, oversized: false });
    });

    it('reports its progress and can be stopped', async () => {
      await writePdf(scanPages());
      const controller = new AbortController();
      const progress = vi.fn(() => controller.abort());
      expect(await analyzePdf(pdf, context({ signal: controller.signal, progress }))).toEqual({ status: 'cancelled' });
      expect(progress).toHaveBeenCalledTimes(1);
    });

    it('rejects a file that is not a PDF', async () => {
      await writeFile(pdf, 'plain text');
      await expect(analyzePdf(pdf, context())).rejects.toThrow('Ce PDF n’a pas pu être lu.');
    });
  });

  describe('convertPdfToCbz', () => {
    it('writes the JPEG of each page, byte for byte, stored as it is', async () => {
      await writePdf(scanPages());
      const progress = vi.fn();
      expect(await convertPdfToCbz(pdf, cbz, context({ progress }))).toEqual({ status: 'ok', pageCount: 3, fileCount: 3 });

      const archive = await CbzArchive.open(cbz);
      expect(archive.pages).toEqual(['0001.jpg', '0002.jpg', '0003.jpg']);
      for (const [index, jpeg] of jpegs.entries()) {
        expect(Buffer.from((await archive.readPage(index)).data).equals(Buffer.from(jpeg))).toBe(true);
      }
      await archive.close();

      const zip = new StreamZip.async({ file: cbz });
      const entries = Object.values(await zip.entries());
      await zip.close();
      expect(entries.map((entry) => entry.method)).toEqual([0, 0, 0]);
      expect(entries.map((entry) => entry.size)).toEqual(jpegs.map((jpeg) => jpeg.length));

      // Only the writing is reported (the pages done before each one, then all of them), not the scan before it.
      expect(progress.mock.calls).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
      expect(await readdir(folder)).toEqual(['book.cbz', 'book.pdf']);
    });

    it('leaves the PDF as it was', async () => {
      await writePdf(scanPages());
      const before = await readFile(pdf);
      await convertPdfToCbz(pdf, cbz, context());
      expect((await readFile(pdf)).equals(before)).toBe(true);
    });

    it('refuses a PDF that is not a pure scan and writes nothing', async () => {
      await writePdf([...scanPages(), { content: 'BT (x) Tj ET' }]);
      expect(await convertPdfToCbz(pdf, cbz, context())).toEqual({ status: 'unsupported' });
      expect(await readdir(folder)).toEqual(['book.pdf']);
    });

    it('stops between two pages and leaves nothing behind', async () => {
      await writePdf(scanPages());
      const controller = new AbortController();
      const progress = vi.fn((processed: number) => {
        if (processed === 1) controller.abort();
      });
      expect(await convertPdfToCbz(pdf, cbz, context({ signal: controller.signal, progress }))).toEqual({ status: 'cancelled' });
      expect(await readdir(folder)).toEqual(['book.pdf']);
    });

    it('stops before writing anything when asked during the scan', async () => {
      await writePdf(scanPages());
      const controller = new AbortController();
      controller.abort();
      expect(await convertPdfToCbz(pdf, cbz, context({ signal: controller.signal }))).toEqual({ status: 'cancelled' });
      expect(await readdir(folder)).toEqual(['book.pdf']);
    });

    it('does not replace an existing CBZ, and leaves no temporary file', async () => {
      await writePdf(scanPages());
      await writeFile(cbz, 'someone else');
      await expect(convertPdfToCbz(pdf, cbz, context())).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(cbz, 'utf8')).toBe('someone else');
      expect(await readdir(folder)).toEqual(['book.cbz', 'book.pdf']);
    });

    it('rejects a PDF it cannot read, leaving nothing behind', async () => {
      await writeFile(pdf, 'plain text');
      await expect(convertPdfToCbz(pdf, cbz, context())).rejects.toThrow('Ce PDF n’a pas pu être lu.');
      expect(await readdir(folder)).toEqual(['book.pdf']);
    });

    it('does not replace a CBZ that appears at its name after the name was chosen, and leaves no temporary file', async () => {
    await writePdf(scanPages());
    // Written once every page is, which is when the archive is closed and checked: after the name was free.
    const run = convertPdfToCbz(
      pdf,
      cbz,
      context({
        progress: (processed, total) => {
          if (processed === total) writeFileSync(cbz, 'someone else, just now');
        },
      }),
    );
    await expect(run).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(cbz, 'utf8')).toBe('someone else, just now');
    expect(await readdir(folder)).toEqual(['book.cbz', 'book.pdf']);
  });

  it('refuses a scan whose copy would be larger than the PDF (one image painted on many pages), writing nothing', async () => {
    const big = paddedJpeg(fakeJpeg({ width: 60, height: 90, components: 3 }), 50_000);
    const bytes = await buildPdf(Array.from({ length: 40 }, (): TestPage => ({ content: fullPageImage() })), {
      mutate(document) {
        const shared = document.context.register(
          document.context.stream(big, { Type: 'XObject', Subtype: 'Image', Width: 60, Height: 90, BitsPerComponent: 8, Filter: 'DCTDecode', ColorSpace: 'DeviceRGB' } as never),
        );
        for (const page of document.getPages()) page.node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).set(PDFName.of('Im0'), shared);
      },
    });
    await writeFile(pdf, bytes);
    expect(await analyzePdf(pdf, context())).toEqual({ status: 'unsupported', pageCount: 40, unsupportedPages: 0, unsupportedAtLeast: false, oversized: true });
    expect(await convertPdfToCbz(pdf, cbz, context())).toEqual({ status: 'unsupported' });
    expect(await readdir(folder)).toEqual(['book.pdf']);
  });

  it('replaces a stale temporary file of an earlier attempt', async () => {
      await writePdf(scanPages());
      await writeFile(`${cbz}.converting.tmp`, 'half written');
      expect(await convertPdfToCbz(pdf, cbz, context())).toMatchObject({ status: 'ok' });
      expect(await readdir(folder)).toEqual(['book.cbz', 'book.pdf']);
    });
  });

  it('names the entries so they sort as text, whatever the page count', () => {
    expect(pageEntryName(0, 3)).toBe('0001.jpg');
    expect(pageEntryName(41, 120)).toBe('0042.jpg');
    expect(pageEntryName(99_999, 100_000)).toBe('100000.jpg');
  });
});
