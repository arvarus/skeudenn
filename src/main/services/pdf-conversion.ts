/**
 * Converting the scanned PDF of one book to a CBZ made of the PDF's own JPEG images (ADR 0033), started from
 * the book's edit window. Like the CBR conversion (ADR 0025) the entry keeps its id, so progress, rating, tags
 * and lists stay, and the PDF goes to `.deletedBySkeudenn` at the root of the organized folder; unlike it, it is
 * one book at a time and a first step says whether the PDF can be converted at all. Or, when asked to keep the
 * PDF (ADR 0034), the PDF and its entry stay as they are and the CBZ becomes a second entry of the same book.
 * Kept out of the IPC layer, which only calls it, so it runs under Vitest.
 * @module
 */
import { constants } from 'node:fs';
import { copyFile, lstat, realpath, stat } from 'node:fs/promises';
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
import type { LibraryRepository } from '../db/library-repository';
import type { SettingsRepository } from '../db/settings-repository';
import { isInside } from '../path-containment';
import type { PdfJobs } from '../pdf/pdf-runner';
import { convertingTemporaryPath } from '../pdf/protocol';
import { isOnlineOnly } from './cloud-files';
import { logFileFailure } from '../logging/debug-log';
import { coverSidecarPath } from './cover-sidecar';
import { moveFile } from './library-organizer';
import type { LibraryNotifier, LibraryRunLock } from './library-organization';
import { nfoPathFor } from './nfo';
import { firstFreeName, isDirectory, markParked, requireTrashFolder } from './organized-folder';
import { removeWithRetry } from './retry-remove';

/** The part of the decoder process the conversion calls (the PDF itself is read by the PDF process, see `PdfJobs`). */
export interface PdfConversionDecoder {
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
   * taken). Without `keepPdf` the entry is pointed at it and the PDF moves to `.deletedBySkeudenn`. With `keepPdf`
   * the PDF stays where it is and its entry is not touched: the CBZ becomes a new entry (see
   * `LibraryRepository.addFormatOf()`: the details and every user's personal data are copied, the reading lists are
   * not), and the PDF's cover and `.nfo` are copied beside it, announced with the new entry. Reports each page
   * written through `onProgress`. Holds the shared lock, whose `cancel()` stops it before its next page. The PDF and
   * the entry are left as they were on a stop or a failure, no new entry is left, and the CBZ removed. An error
   * result when the PDF turns out not to be a pure scan.
   */
  convert(id: string, keepPdf?: boolean, onProgress?: (progress: ScanProgress) => void): Promise<ConvertPdfResult>;
}

/** Whether the page count read from the PDF is not the one the library recorded when the book was scanned (0: not known, nothing to compare). */
function pageCountDiffers(recorded: number, found: number): boolean {
  return recorded > 0 && recorded !== found;
}

/** Whether `directory`, with its links followed, is the organized folder (itself followed) or inside it; false when either can't be resolved. */
async function realFolderIsInside(root: string, directory: string): Promise<boolean> {
  try {
    const [realRoot, realDirectory] = await Promise.all([realpath(root), realpath(directory)]);
    return realDirectory === realRoot || isInside(realRoot, realDirectory);
  } catch {
    return false;
  }
}

/** Copies a sidecar of the PDF (its cover, its `.nfo`) to the CBZ's name: a regular file only, never over one that is there. Best effort. */
async function copySidecar(from: string, to: string): Promise<void> {
  try {
    if (!(await lstat(from)).isFile()) return;
    await copyFile(from, to, constants.COPYFILE_EXCL);
  } catch {
    // None to copy, or one already there: the book simply has no such file beside it.
  }
}

/**
 * Builds the converter around the library, the decoder (covers) and the PDF jobs (the reading of the PDF, in a process
 * of its own: ADR 0035); `lock` is the one shared with the other runs over the files.
 */
export function createPdfConverter(
  repo: LibraryRepository,
  settings: SettingsRepository,
  decoder: PdfConversionDecoder,
  jobs: PdfJobs,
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
    // The path is inside the folder in name; the folder it is in must be inside it in fact (a subfolder that is a link or a
    // junction to elsewhere would have the CBZ written, and the PDF moved out of the library, beyond the organized folder).
    // The CBZ goes in that same folder.
    if (!(await realFolderIsInside(root, path.dirname(entry.path)))) return { reason: 'outsideOrganizedFolder' };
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
        const analysis = await jobs.analyzePdf(checked.from, { signal, onProgress: follow(checked.from, onProgress) });
        // The pages the library recorded (read by the reader's own PDF library) must be those that would be copied.
        if (analysis.status === 'convertible' && pageCountDiffers(checked.pageCount, analysis.pageCount)) {
          return { status: 'error', message: t('errors:pdfConversion.pageCountMismatch', { found: analysis.pageCount, expected: checked.pageCount }) };
        }
        return analysis;
      } catch (error) {
        logFileFailure('PDF analysis', id, error);
        return { status: 'error', message: errorText(error) };
      } finally {
        onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '' });
        lock.end();
      }
    },

    async convert(id, keepPdf = false, onProgress = () => undefined) {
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
        // Kept, the PDF goes nowhere: no trash is needed.
        const trash = keepPdf ? null : await requireTrashFolder(checked.root);
        to = await firstFreeName(path.dirname(from), stem, '.cbz', (candidate) => !repo.hasPath(candidate));
        const result = await jobs.convertPdf(from, to, { signal, onProgress: follow(from, onProgress) });
        if (result.status === 'cancelled') {
          // The process was killed where it stood: what it had made goes, a CBZ it had just published included (it was never an entry).
          await removeWithRetry(to);
          await removeWithRetry(convertingTemporaryPath(to));
          return { status: 'cancelled' };
        }
        if (result.status === 'unsupported') return { status: 'error', message: t('errors:pdfConversion.unsupported') };
        if (pageCountDiffers(checked.pageCount, result.pageCount)) {
          throw new Error(t('errors:pdfConversion.pageCountMismatch', { found: result.pageCount, expected: checked.pageCount }));
        }

        if (trash === null) {
          // Kept (no trash folder was asked for): the PDF and its entry stay as they are: the CBZ is a new entry, written with the personal data in one transaction.
          const added = repo.addFormatOf(id, to, {
            pageCount: result.pageCount,
            fileCount: result.fileCount,
            fileSize: await stat(to).then((info) => info.size, () => 0),
          });
          // Refused (the path taken meanwhile, the book gone), or thrown ("database is locked"…): handled below, the CBZ goes.
          if (!added) throw new Error('path refused');
          committed = true;
          // Past this point the CBZ is a book of the library: what follows is best effort and never undoes it.
          await copySidecar(coverSidecarPath(from), coverSidecarPath(to));
          await copySidecar(nfoPathFor(from), nfoPathFor(to));
          await decoder.thumbnail(to).catch(() => undefined);
          // Not when the user switched meanwhile to one who doesn't see it.
          if (repo.get(added.id)) notify({ scope: 'library', upserted: [added] });
          return { status: 'ok', pageCount: result.pageCount };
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
          // The CBZ's pages are the PDF's images, not its rendered pages: their size is measured again.
          repo.clearImageStats(id);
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
            // A process killed mid-way couldn't remove its own temporary file.
            await removeWithRetry(convertingTemporaryPath(to));
          }
        }
        logFileFailure('PDF conversion', from ?? id, error);
        const failure = t('errors:pdfConversion.failed', { message: errorText(error) });
        return { status: 'error', message: stillParked ? `${failure} ${t('errors:pdfConversion.stillParked', { path: stillParked })}` : failure };
      } finally {
        onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '' });
        lock.end();
      }
    },
  };
}
