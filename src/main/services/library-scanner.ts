/**
 * Walks a directory tree for comics and registers everything it finds in the library.
 * @module
 */
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import { isSupportedComicFile } from '../../shared/comic';
import {
  DELETED_BY_SKEUDENN_FOLDER,
  isHiddenFolderName,
  MAX_REPORTED_FAILURES,
  type ScanFailure,
  type ScanProgress,
} from '../../shared/library';
import { errorText } from '../../shared/errors';
import type { ArchiveSummary } from '../decoder/protocol';
import type { LibraryRepository } from '../db/library-repository';
import { readNfoFor } from './nfo';

/** Counts reported at the end of `scanIntoLibrary`. */
export interface ScanSummary {
  added: number;
  skipped: number;
  failed: number;
  /** The first `MAX_REPORTED_FAILURES` files that failed, with the reason. */
  failures: ScanFailure[];
  total: number;
  /** The entries this scan created, for the library organization. */
  addedEntries: { id: string; path: string }[];
  /** Stopped through the signal before the last file: `added + skipped + failed` is then below `total`. */
  cancelled: boolean;
}

/**
 * Every supported comic under `directory`, recursively, sorted so a scan walks a series in a
 * predictable order. Directories that can't be read (permissions, a disconnected network share)
 * are skipped rather than failing the whole scan, and so are the hidden folders (names starting
 * with a dot), at any depth, unless `ignoreHiddenFolders` is false (the user's setting of the same
 * name). The `.deletedBySkeudenn` parking folder is skipped at any depth whatever it says, or the
 * books parked there would be added back. Symlinks are never followed: `isDirectory()` is
 * false for them, which also rules out cycles. The folder given is always walked, whatever its own name.
 */
export async function collectComicFiles(directory: string, ignoreHiddenFolders = true): Promise<string[]> {
  const found: string[] = [];

  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // The parking folder is never part of the library; a hidden folder (`.cache`, `.git`…) is not either, unless the user asked.
        const skipped = entry.name === DELETED_BY_SKEUDENN_FOLDER || (ignoreHiddenFolders && isHiddenFolderName(entry.name));
        if (!skipped) await walk(fullPath);
      } else if (entry.isFile() && isSupportedComicFile(entry.name)) {
        found.push(fullPath);
      }
    }
  }

  await walk(directory);
  return found;
}

/**
 * Adds every comic under `directory` to the library. Each file has to be opened to learn its page
 * count — that's the slow part, and why `onProgress` reports file by file. Files already in the
 * library are skipped without being opened, and one unreadable file only costs itself (`failed`),
 * never the rest of the scan. Opening is `inspect`'s job (the decoder process, which also caches the
 * cover): the scanner itself never parses an archive, it only owns the walk and the database.
 * An aborted `signal` stops it between two files. `ignoreHiddenFolders` is the setting of that name, as
 * {@link collectComicFiles} takes it.
 */
export async function scanIntoLibrary(
  repo: LibraryRepository,
  directory: string,
  onProgress: (progress: ScanProgress) => void,
  inspect: (filePath: string) => Promise<ArchiveSummary>,
  // Checked between files: an aborted scan stops after the file in hand and returns what it did.
  signal?: AbortSignal,
  ignoreHiddenFolders = true,
): Promise<ScanSummary> {
  onProgress({ phase: 'scanning', processed: 0, total: 0, currentFile: directory });
  const files = await collectComicFiles(directory, ignoreHiddenFolders);

  const summary: ScanSummary = { added: 0, skipped: 0, failed: 0, failures: [], total: files.length, addedEntries: [], cancelled: false };

  for (const [index, filePath] of files.entries()) {
    if (signal?.aborted) {
      summary.cancelled = true;
      break;
    }
    onProgress({ phase: 'importing', processed: index, total: files.length, currentFile: filePath });

    if (repo.hasPath(filePath)) {
      summary.skipped += 1;
      continue;
    }

    try {
      const { pageCount, fileCount } = await inspect(filePath);
      const { size } = await stat(filePath);
      const title = path.basename(filePath, path.extname(filePath));
      // Another run may have registered the file while it was being opened.
      if (repo.register(filePath, title, pageCount, fileCount, size) === 'existing') {
        summary.skipped += 1;
        continue;
      }
      summary.added += 1;
      const id = repo.idOfPath(filePath);
      if (id) {
        summary.addedEntries.push({ id, path: filePath });
        // A `.nfo` next to the comic documents the new row (never an existing one).
        const nfo = await readNfoFor(filePath);
        if (nfo) repo.updateMetadata(id, nfo);
      }
    } catch (error) {
      summary.failed += 1;
      if (summary.failures.length < MAX_REPORTED_FAILURES) {
        summary.failures.push({ path: filePath, reason: errorText(error) });
      }
    }
  }

  onProgress({ phase: 'done', processed: files.length, total: files.length, currentFile: '' });
  return summary;
}
