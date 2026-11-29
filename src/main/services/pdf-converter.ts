/**
 * Writing the scanned PDF of a book as a CBZ made of the PDF's own JPEG images. The decoder process does it:
 * it reads the PDF (see `pdf-scan.ts`), copies the JPEG stream of each page byte for byte into a ZIP that
 * stores it without recompression (nothing is decoded or re-encoded, so nothing is lost), checks the result
 * and only then gives it its name. The PDF itself is never touched here (the caller decides what becomes of it).
 * @module
 */
import { constants as fsConstants, createWriteStream } from 'node:fs';
import { copyFile, link, unlink } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';

import { t } from '../../shared/i18n';
import { CbzArchive } from './cbz-archive';
import { isConvertible, scanPdf, type ScanContext } from './pdf-scan';
import { removeWithRetry } from './retry-remove';

/** What the decoder tells about a PDF it analysed: see {@link analyzePdf}. */
export type PdfAnalysis =
  | { status: 'convertible'; pageCount: number }
  | {
      status: 'unsupported';
      pageCount: number;
      /** Pages that are not a scanned image; "at least" when `unsupportedAtLeast`, the scan having stopped there. */
      unsupportedPages: number;
      unsupportedAtLeast: boolean;
      /** Every page is a scanned image, but the copy would be larger than the PDF allows (one image painted on many pages). */
      oversized: boolean;
    }
  | { status: 'cancelled' };

/** What the decoder tells about a PDF it converted: see {@link convertPdfToCbz}. */
export type PdfConversion =
  | { status: 'ok'; pageCount: number; fileCount: number }
  | { status: 'unsupported' }
  | { status: 'cancelled' };

/** Raised inside the archive writer to stop it; never leaves this module. */
class Cancelled extends Error {}

/** The name of the entry of page `index` (0-based) in a book of `pageCount` pages: `0001.jpg`, `0002.jpg`…, wide enough to sort as text. */
export function pageEntryName(index: number, pageCount: number): string {
  return `${String(index + 1).padStart(Math.max(4, String(pageCount).length), '0')}.jpg`;
}

/**
 * Looks at the PDF at `pdfPath` and says whether it is a pure scan that {@link convertPdfToCbz} can copy: its
 * page count, and when it isn't, how many pages are not a scanned image. Reports each page through
 * `context.progress`; stops before the next page when `context.signal` is aborted. Nothing is written.
 */
export async function analyzePdf(pdfPath: string, context: ScanContext): Promise<PdfAnalysis> {
  const scan = await scanPdf(pdfPath, context);
  if (scan.status === 'cancelled') return scan;
  return isConvertible(scan)
    ? { status: 'convertible', pageCount: scan.pageCount }
    : {
        status: 'unsupported',
        pageCount: scan.pageCount,
        unsupportedPages: scan.unsupportedPages,
        unsupportedAtLeast: scan.truncated,
        oversized: scan.oversized,
      };
}

/**
 * Writes the PDF at `pdfPath` as a CBZ at `cbzPath`: the PDF is scanned again (it may have changed since the
 * analysis), and only a pure scan is converted, each page's JPEG as the entry `0001.jpg`, `0002.jpg`… The
 * archive is written beside its destination, checked (same pages, in order, byte for byte the PDF's streams)
 * and only then renamed, so a failure or a stop at any point leaves no half-written CBZ. Refuses to replace an
 * existing `cbzPath`. Reports each page written through `context.progress` (not the scan that comes first); `context.signal` stops it before the
 * next page.
 */
export async function convertPdfToCbz(pdfPath: string, cbzPath: string, context: ScanContext): Promise<PdfConversion> {
  // The scan is silent: the progress reported is the writing, page by page, which is what takes the time.
  const scan = await scanPdf(pdfPath, { signal: context.signal, progress: () => undefined });
  if (scan.status === 'cancelled') return scan;
  if (!isConvertible(scan)) return { status: 'unsupported' };
  const jpegs = scan.jpegs as Uint8Array[];
  const limit = scan.outputLimit;

  const temporary = `${cbzPath}.converting.tmp`;
  try {
    await removeWithRetry(temporary);
    if (!(await writeStored(temporary, jpegs, limit, context))) return { status: 'cancelled' };
    await verify(temporary, jpegs, pdfPath, context.signal);
    if (context.signal.aborted) {
      await removeWithRetry(temporary);
      return { status: 'cancelled' };
    }
    await publish(temporary, cbzPath);
    return { status: 'ok', pageCount: jpegs.length, fileCount: jpegs.length };
  } catch (error) {
    await removeWithRetry(temporary);
    throw error;
  }
}

/**
 * Gives the finished archive its name without ever replacing a file that is there, even one that appeared since
 * the name was chosen: a hard link fails with `EEXIST` when the name is taken, and the temporary name is then
 * dropped. Where the file system has no hard links (FAT, some network drives) the file is copied with
 * `COPYFILE_EXCL`, which refuses an existing destination the same way, then the temporary file is dropped.
 */
async function publish(temporary: string, destination: string): Promise<void> {
  try {
    await link(temporary, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    try {
      await copyFile(temporary, destination, fsConstants.COPYFILE_EXCL);
    } catch (copyError) {
      // A copy that failed midway leaves a partial file, ours only when the failure isn't the name being taken.
      if ((copyError as NodeJS.ErrnoException).code !== 'EEXIST') await removeWithRetry(destination);
      throw copyError;
    }
  }
  await unlink(temporary).catch(() => removeWithRetry(temporary));
}

/**
 * Writes `jpegs` as stored entries of a ZIP at `file` (which must not exist: the stale one is removed before), at most
 * `limit` bytes of them; false when stopped (the partial file is removed). A page painted several times is written
 * each time, so the total is bounded here too, whatever the scan said.
 */
async function writeStored(file: string, jpegs: Uint8Array[], limit: number, context: ScanContext): Promise<boolean> {
  const out = new ZipFile();
  const stream = createWriteStream(file, { flags: 'wx' });
  let bytesWritten = 0;
  // yazl reports a failure of an entry's source as an event of the archive, not through the stream: an unhandled one would end the process.
  const failed = new Promise<never>((_resolve, reject) => out.once('error', reject));
  const written = pipeline(out.outputStream, stream);
  const mtime = new Date();
  for (const [index, jpeg] of jpegs.entries()) {
    out.addReadStreamLazy(pageEntryName(index, jpegs.length), { mtime, compress: false }, (callback) => {
      // Checked between two pages only: the page being written is finished.
      if (context.signal.aborted) return callback(new Cancelled(), undefined as never);
      bytesWritten += jpeg.length;
      if (bytesWritten > limit) return callback(new Error(t('errors:pdfConversion.unsupported')), undefined as never);
      context.progress(index, jpegs.length);
      const page = new PassThrough();
      page.end(Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength));
      callback(null, page);
    });
  }
  out.end();
  try {
    await Promise.race([written, failed]);
    context.progress(jpegs.length, jpegs.length);
    return true;
  } catch (error) {
    // The race may have been lost to the archive's own failure: the file stays open until it is closed.
    stream.destroy();
    await new Promise<void>((resolve) => (stream.closed ? resolve() : stream.once('close', () => resolve())));
    await removeWithRetry(file);
    if (error instanceof Cancelled) return false;
    throw error;
  }
}

/** Checks the archive opens and holds the PDF's pages, in order, each byte for byte the JPEG of the PDF. */
async function verify(archivePath: string, jpegs: Uint8Array[], original: string, signal: AbortSignal): Promise<void> {
  const archive = await CbzArchive.open(archivePath);
  try {
    const expected = jpegs.map((_jpeg, index) => pageEntryName(index, jpegs.length));
    const same = archive.pages.length === expected.length && archive.pages.every((page, index) => page === expected[index]);
    if (!same || archive.fileCount !== jpegs.length) throw new Error(t('errors:pdfConversion.verifyFailed', { path: original }));
    for (const [index, jpeg] of jpegs.entries()) {
      if (signal.aborted) return;
      const page = await archive.readPage(index);
      if (!Buffer.from(page.data.buffer, page.data.byteOffset, page.data.byteLength).equals(jpeg)) {
        throw new Error(t('errors:pdfConversion.verifyFailed', { path: original }));
      }
    }
  } finally {
    await archive.close();
  }
}
