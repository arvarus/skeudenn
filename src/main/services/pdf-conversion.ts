/**
 * Converting the scanned PDF of one book to a CBZ made of the PDF's own JPEG images (ADR 0033), started from
 * the book's edit window. Like the CBR conversion (ADR 0025) the entry keeps its id, so progress, rating, tags
 * and lists stay, and the PDF goes to `.deletedBySkeudenn` at the root of the organized folder; unlike it, it is
 * one book at a time and a first step says whether the PDF can be converted at all. Kept out of the IPC layer,
 * which only calls it, so it runs under Vitest.
 * @module
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { comicFormat } from '../../shared/comic';
import { errorText } from '../../shared/errors';
import { t } from '../../shared/i18n';
import type {
  AnalyzePdfResult,
  ConvertPdfResult,
  PdfConversionStatus,
  PdfConversionUnavailable,
  ScanProgress,
} from '../../shared/library';
import { pdfConversionUnavailableMessage } from '../../shared/pdf-conversion';
import type { StreamedCallOptions } from '../decoder/protocol';
import type { LibraryRepository } from '../db/library-repository';
import type { SettingsRepository } from '../db/settings-repository';
import { isInside } from '../path-containment';
import { isOnlineOnly } from './cloud-files';
import { coverSidecarPath } from './cover-sidecar';
import { moveFile } from './library-organizer';
import type { LibraryNotifier, LibraryRunLock } from './library-organization';
import { nfoPathFor } from './nfo';
import { firstFreeName, isDirectory, markParked, requireTrashFolder } from './organized-folder';
import type { PdfAnalysis, PdfConversion } from './pdf-converter';
import { removeWithRetry } from './retry-remove';

/** The part of the decoder process the conversion calls. */
export interface PdfConversionDecoder {
  /** Says whether a PDF is a pure scan that can be copied page by page; progress and stop through `options`. */
  analyzePdf(pdfPath: string, options: StreamedCallOptions): Promise<PdfAnalysis>;
  /** Writes a scanned PDF as a CBZ, checked before it appears; progress and stop through `options`. */
  convertPdf(pdfPath: string, cbzPath: string, options: StreamedCallOptions): Promise<PdfConversion>;
  /** Deletes a book's cached thumbnail. */
  removeThumbnail(filePath: string): Promise<void>;
  /** A book's cover thumbnail, generated when missing (here, to have the CBZ's ready). */
  thumbnail(filePath: string): Promise<unknown>;
}

/** The conversion of one book's PDF, as the handlers use it; built once in `main.ts`. */
export interface PdfConverter {
  /** Whether the book's PDF can be converted (it is in the organized folder and its file is here), else why not. Nothing is read. */
  status(id: string): Promise<PdfConversionStatus>;
  /**
   * Reads the book's PDF and says whether every page of it is a scanned image a CBZ can hold as it is, reporting
   * each page through `onProgress`. Writes nothing. Holds the shared lock, whose `cancel()` stops it before its next
   * page, with `cancelled` set. An error result when the book can't be converted (see `status()`), another run holds the lock, or the PDF can't be read.
   */
  analyze(id: string, onProgress?: (progress: ScanProgress) => void): Promise<AnalyzePdfResult>;
  /**
   * Converts the book's PDF: the CBZ is written beside it (checked, then named like the PDF, `name (2).cbz` when
   * taken), the entry is pointed at it and the PDF moves to `.deletedBySkeudenn`. Reports each page written through
   * `onProgress`. Holds the shared lock, whose `cancel()` stops it before its next page. The PDF and the entry are
   * left as they were on a stop or a failure, and the CBZ removed. An error result when the PDF turns out not to be a pure scan.
   */
  convert(id: string, onProgress?: (progress: ScanProgress) => void): Promise<ConvertPdfResult>;
}

/** Whether the page count read from the PDF is not the one the library recorded when the book was scanned (0: not known, nothing to compare). */
function pageCountDiffers(recorded: number, found: number): boolean {
  return recorded > 0 && recorded !== found;
}

/** Builds the converter around the library and the decoder; `lock` is the one shared with the other runs over the files. */
export function createPdfConverter(
  repo: LibraryRepository,
  settings: SettingsRepository,
  decoder: PdfConversionDecoder,
  notify: LibraryNotifier,
  lock: LibraryRunLock,
): PdfConverter {
  /** Why the book can't be converted, or the book's PDF path and the organized folder when it can. */
  const check = async (id: string): Promise<{ from: string; root: string; pageCount: number } | { reason: PdfConversionUnavailable }> => {
    const entry = repo.get(id);
    if (!entry) return { reason: 'fileMissing' };
    if (comicFormat(entry.path) !== 'PDF') return { reason: 'notPdf' };
    const { libraryOrganization: mode, libraryOrganizationFolder: root } = settings.getAll();
    if (mode === 'off' || root === '') return { reason: 'organizationOff' };
    if (!(await isDirectory(root))) return { reason: 'folderUnreachable' };
    if (!isInside(root, entry.path)) return { reason: 'outsideOrganizedFolder' };
    if (!(await stat(entry.path).then((info) => info.isFile(), () => false))) return { reason: 'fileMissing' };
    // A placeholder of a cloud drive would be downloaded whole by reading it.
    if (await isOnlineOnly(entry.path)) return { reason: 'cloudPlaceholder' };
    return { from: entry.path, root, pageCount: entry.pageCount };
  };

  /** Reports the pages of a decoder call as the progress of a run on `from`. */
  const follow = (from: string, onProgress: (progress: ScanProgress) => void) => (processed: number, total: number) =>
    onProgress({ phase: 'importing', processed, total, currentFile: from });

  return {
    async status(id) {
      const checked = await check(id);
      return 'reason' in checked ? { status: 'unavailable', reason: checked.reason } : { status: 'ok' };
    },

    async analyze(id, onProgress = () => undefined) {
      const signal = lock.tryStart('convert');
      if (!signal) return { status: 'error', message: lock.busyMessage() };
      try {
        const checked = await check(id);
        if ('reason' in checked) return { status: 'error', message: pdfConversionUnavailableMessage(checked.reason) };
        const analysis = await decoder.analyzePdf(checked.from, { signal, onProgress: follow(checked.from, onProgress) });
        // The pages the library recorded (read by the reader's own PDF library) must be those that would be copied.
        if (analysis.status === 'convertible' && pageCountDiffers(checked.pageCount, analysis.pageCount)) {
          return { status: 'error', message: t('errors:pdfConversion.pageCountMismatch', { found: analysis.pageCount, expected: checked.pageCount }) };
        }
        return analysis;
      } catch (error) {
        return { status: 'error', message: errorText(error) };
      } finally {
        onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '' });
        lock.end();
      }
    },

    async convert(id, onProgress = () => undefined) {
      const signal = lock.tryStart('convert');
      if (!signal) return { status: 'error', message: lock.busyMessage() };
      // Where the CBZ goes, where the PDF was parked, and whether the entry names the CBZ yet: a failure undoes what it must.
      let to: string | null = null;
      let from: string | null = null;
      let parked: string | null = null;
      let committed = false;
      let stillParked: string | null = null;
      try {
        const checked = await check(id);
        if ('reason' in checked) return { status: 'error', message: pdfConversionUnavailableMessage(checked.reason) };
        from = checked.from;
        const stem = path.basename(from, path.extname(from));
        // Checked before converting: a trash that is a link or a junction fails the conversion, nothing is moved through it.
        const trash = await requireTrashFolder(checked.root);
        to = await firstFreeName(path.dirname(from), stem, '.cbz', (candidate) => !repo.hasPath(candidate));
        const result = await decoder.convertPdf(from, to, { signal, onProgress: follow(from, onProgress) });
        if (result.status === 'cancelled') return { status: 'cancelled' };
        if (result.status === 'unsupported') return { status: 'error', message: t('errors:pdfConversion.unsupported') };
        if (pageCountDiffers(checked.pageCount, result.pageCount)) {
          throw new Error(t('errors:pdfConversion.pageCountMismatch', { found: result.pageCount, expected: checked.pageCount }));
        }

        // The PDF leaves the library folders for good only once the CBZ exists and was checked.
        const target = await firstFreeName(trash, stem, path.extname(from), () => true);
        await moveFile(from, target);
        parked = target;
        await markParked(target);
        // The database refused (or threw, "database is locked"…): handled below, the PDF goes back.
        if (!repo.updatePath(id, to)) throw new Error('path refused');
        committed = true;
        // Past this point the CBZ is the book: what follows is best effort and never undoes it.
        try {
          repo.updateFileStats(id, result.fileCount, await stat(to).then((info) => info.size, () => 0));
        } catch {
          // The sizes shown are refreshed by the next resynchronization.
        }
        // The cover kept beside the comic and its `.nfo` follow it; the old thumbnail goes and the new one is made.
        await moveFile(coverSidecarPath(from), coverSidecarPath(to)).catch(() => undefined);
        await moveFile(nfoPathFor(from), nfoPathFor(to)).catch(() => undefined);
        await decoder.removeThumbnail(from).catch(() => undefined);
        await decoder.thumbnail(to).catch(() => undefined);
        notify({ scope: 'library' });
        return { status: 'ok', pageCount: result.pageCount };
      } catch (error) {
        // Before the entry named the CBZ nothing half-done is left: it still names the PDF, put back where it was.
        if (!committed) {
          // The PDF must not be lost: when it can't go back, the message says where it is.
          if (parked && from) {
            try {
              await moveFile(parked, from);
            } catch {
              stillParked = parked;
            }
          }
          if (to) {
            await removeWithRetry(to);
            // A decoder killed mid-way couldn't remove its own temporary file.
            await removeWithRetry(`${to}.converting.tmp`);
          }
        }
        const failure = t('errors:pdfConversion.failed', { message: errorText(error) });
        return { status: 'error', message: stillParked ? `${failure} ${t('errors:pdfConversion.stillParked', { path: stillParked })}` : failure };
      } finally {
        onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '' });
        lock.end();
      }
    },
  };
}
