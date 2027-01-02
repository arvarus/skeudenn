/**
 * Walks a directory tree for comics and registers everything it finds in the library.
 * @module
 */
import type { Dirent } from 'node:fs';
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
import { createLimiter, DISK_CONCURRENCY } from '../concurrency';
import { logFileFailure } from '../logging/debug-log';
import { foldPath } from '../path-containment';
import type { ArchiveSummary } from '../decoder/protocol';
import type { LibraryRepository } from '../db/library-repository';
import { COVER_SIDECAR_SUFFIX } from './cover-sidecar';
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
  /** Milliseconds spent listing the files, for the debug log. */
  walkMs: number;
  /** Milliseconds spent going through them, for the debug log. */
  importMs: number;
  /** The part of `importMs` spent on the files that failed, which are tried again by every scan. */
  failedMs: number;
}

/** What one walk of a {@link createFolderWalker} walker found. */
export interface FolderWalk {
  /** Every supported comic under the folder, in the order {@link collectComicFiles} gives. */
  files: string[];
  /** An earlier walk of this walker had already listed the folder, so it wasn't read again. */
  covered: boolean;
}

/**
 * Walks folders as {@link collectComicFiles} does, reading each directory once however many walks reach
 * it: a folder an earlier walk listed (or a part of it, when the folder walked first is inside this one)
 * isn't read again. Only the directories really read are reused, so a folder an earlier walk didn't enter
 * (hidden, parking folder, symlink or junction) or couldn't read is read normally. Names are matched with
 * the platform's case rules; two directories of one walk that only differ by case (a case-sensitive folder
 * on Windows) are not reused. The paths are built from the folder as given, whoever listed it. The
 * listings are as old as the first walk: a walker is meant for one run.
 *
 * A walk lists `DISK_CONCURRENCY` directories at once; the files come in the order a walk of one
 * directory at a time would give. An aborted `signal` leaves the directories not listed yet unread: the
 * walk then returns what it had found.
 */
export function createFolderWalker(ignoreHiddenFolders = true) {
  // `null`: two directories share the key, neither listing can stand for it.
  const listings = new Map<string, Dirent[] | null>();
  const sidecars = new Set<string>();

  async function walk(directory: string, signal?: AbortSignal): Promise<FolderWalk> {
    // Kept apart until the walk ends: a walk never reuses its own listings.
    const read: [string, Dirent[]][] = [];
    const covered = Boolean(listings.get(foldPath(directory)));
    const limit = createLimiter(DISK_CONCURRENCY);

    async function list(current: string): Promise<Dirent[] | null> {
      const key = foldPath(current);
      const known = listings.get(key);
      if (known) return known;
      return limit(async () => {
        if (signal?.aborted) return null;
        try {
          const entries = await readdir(current, { withFileTypes: true });
          entries.sort((a, b) => a.name.localeCompare(b.name));
          read.push([key, entries]);
          return entries;
        } catch {
          return null;
        }
      });
    }

    /** The comics under `current`, subdirectories listed side by side but placed where their name sorts. */
    async function visit(current: string): Promise<string[]> {
      const entries = await list(current);
      if (!entries) return [];
      const parts: (string | Promise<string[]>)[] = [];
      for (const entry of entries) {
        const fullPath = path.join(current, entry.name);
        if (entry.isDirectory()) {
          // The parking folder is never part of the library; a hidden folder (`.cache`, `.git`…) is not either, unless the user asked.
          const skipped = entry.name === DELETED_BY_SKEUDENN_FOLDER || (ignoreHiddenFolders && isHiddenFolderName(entry.name));
          if (!skipped) parts.push(visit(fullPath));
        } else if (entry.isFile()) {
          if (isSupportedComicFile(entry.name)) parts.push(fullPath);
          else if (entry.name.endsWith('.nfo') || entry.name.endsWith(COVER_SIDECAR_SUFFIX)) sidecars.add(fullPath);
        }
      }
      const files: string[] = [];
      for (const part of await Promise.all(parts)) {
        if (typeof part === 'string') files.push(part);
        else for (const filePath of part) files.push(filePath);
      }
      return files;
    }

    const files = await visit(directory);
    for (const [key, entries] of read) listings.set(key, listings.has(key) ? null : entries);
    return { files, covered };
  }

  return {
    /** Walks one folder. */
    walk,
    /** The `.nfo` and cover sidecar files the walks saw, by their exact path. */
    sidecars: sidecars as ReadonlySet<string>,
  };
}

/**
 * Every supported comic under `directory`, recursively, sorted so a scan walks a series in a
 * predictable order. Directories that can't be read (permissions, a disconnected network share)
 * are skipped rather than failing the whole scan, and so are the hidden folders (names starting
 * with a dot), at any depth, unless `ignoreHiddenFolders` is false (the user's setting of the same
 * name). The `.deletedBySkeudenn` parking folder is skipped at any depth whatever it says, or the
 * books parked there would be added back. Symlinks are never followed: `isDirectory()` is
 * false for them, which also rules out cycles. The folder given is always walked, whatever its own name.
 * Several directories are listed at once, and an aborted `signal` stops listing ({@link createFolderWalker}).
 */
export async function collectComicFiles(directory: string, ignoreHiddenFolders = true, signal?: AbortSignal): Promise<string[]> {
  return (await createFolderWalker(ignoreHiddenFolders).walk(directory, signal)).files;
}

/**
 * Registers one comic the library doesn't have, with what its `.nfo` says. When the `.nfo` holds the
 * archive's facts and the file still has the size they record, the archive isn't opened at all (not even
 * to make its cover, which is made later when missing); only the file's size is looked at, so a cloud
 * placeholder isn't downloaded. Otherwise `inspect` opens it. The `.nfo`'s information is applied to the
 * new row only. `created` is false when another run registered the file meanwhile. Throws when the file
 * can't be opened.
 */
export async function registerComicFile(
  repo: LibraryRepository,
  filePath: string,
  inspect: (filePath: string) => Promise<ArchiveSummary>,
): Promise<{ created: boolean; id: string | null }> {
  const nfo = await readNfoFor(filePath);
  const title = path.basename(filePath, path.extname(filePath));
  let facts = nfo?.facts ?? null;
  if (facts && (await stat(filePath)).size !== facts.fileSize) facts = null;

  let status: 'created' | 'existing';
  if (facts) {
    const pageSize = { width: facts.avgPageWidth, height: facts.avgPageHeight };
    status = repo.register(filePath, title, facts.pageCount, facts.fileCount, facts.fileSize, pageSize);
  } else {
    const { pageCount, fileCount } = await inspect(filePath);
    const { size } = await stat(filePath);
    status = repo.register(filePath, title, pageCount, fileCount, size);
  }
  const id = repo.idOfPath(filePath);
  if (status === 'created' && id && nfo?.metadata) repo.applyFileMetadata(id, nfo.metadata);
  return { created: status === 'created', id };
}

/** What {@link addComicFile} did: `exists` when the user already saw the book, `added` when they see it now and didn't before. */
export type AddedComicFile =
  | { status: 'exists' }
  | {
      status: 'added';
      /** The entry this call created, for the library organization; null when the library already held the book. */
      createdId: string | null;
    };

/**
 * Adds one comic the user picked ("add a file"): a file the library doesn't know is registered (see
 * {@link registerComicFile}), one it holds for other users only is not added twice; either way the book
 * becomes `userId`'s own. Throws when the file can't be opened.
 */
export async function addComicFile(
  repo: LibraryRepository,
  filePath: string,
  inspect: (filePath: string) => Promise<ArchiveSummary>,
  userId: string,
): Promise<AddedComicFile> {
  const known = repo.idOfPath(filePath);
  if (known) {
    if (repo.isVisible(known, userId)) return { status: 'exists' };
    repo.claim(known, userId);
    return { status: 'added', createdId: null };
  }
  const { created, id } = await registerComicFile(repo, filePath, inspect);
  if (id) repo.claim(id, userId);
  return { status: 'added', createdId: created ? id : null };
}

/**
 * Adds every comic under `directory` to the library. A file has to be opened to learn its page
 * count, unless its `.nfo` records it (see {@link registerComicFile}) — that's the slow part, and why
 * `onProgress` reports file by file. Files already in the
 * library are skipped without being opened, and one unreadable file only costs itself (`failed`),
 * never the rest of the scan. Opening is `inspect`'s job (the decoder process, which also caches the
 * cover): the scanner itself never parses an archive, it only owns the walk and the database.
 * An aborted `signal` stops it between two directories of the walk or two files. `ignoreHiddenFolders` is the setting of that name, as
 * {@link collectComicFiles} takes it. `listFiles` lists the directory's comics (a resynchronization gives its
 * own walker, which reads each directory once over all its folders).
 */
export async function scanIntoLibrary(
  repo: LibraryRepository,
  directory: string,
  onProgress: (progress: ScanProgress) => void,
  inspect: (filePath: string) => Promise<ArchiveSummary>,
  // Checked between directories and files: an aborted scan stops after what is in hand and returns what it did.
  signal?: AbortSignal,
  ignoreHiddenFolders = true,
  // Called with each comic of the directory the library holds (added now or before): what makes them the
  // user's own when the folder isn't watched (ADR 0045).
  claim?: (id: string) => void,
  listFiles: (directory: string, ignoreHiddenFolders: boolean, signal?: AbortSignal) => Promise<string[]> = collectComicFiles,
): Promise<ScanSummary> {
  const claimFile = (filePath: string) => {
    // Without a claim (resynchronization, watched folder), a known file costs no query for its id.
    if (!claim) return;
    const id = repo.idOfPath(filePath);
    if (id) claim(id);
  };
  onProgress({ phase: 'scanning', processed: 0, total: 0, currentFile: directory });
  const walkStart = performance.now();
  const files = await listFiles(directory, ignoreHiddenFolders, signal);
  const importStart = performance.now();

  const summary: ScanSummary = { added: 0, skipped: 0, failed: 0, failures: [], total: files.length, addedEntries: [], cancelled: signal?.aborted === true, walkMs: importStart - walkStart, importMs: 0, failedMs: 0 };

  for (const [index, filePath] of files.entries()) {
    if (signal?.aborted) {
      summary.cancelled = true;
      break;
    }
    onProgress({ phase: 'importing', processed: index, total: files.length, currentFile: filePath });

    if (repo.hasPath(filePath)) {
      claimFile(filePath);
      summary.skipped += 1;
      continue;
    }

    const opened = performance.now();
    try {
      const { created, id } = await registerComicFile(repo, filePath, inspect);
      if (id) claim?.(id);
      // Another run may have registered the file while it was being opened.
      if (!created) {
        summary.skipped += 1;
        continue;
      }
      summary.added += 1;
      if (id) summary.addedEntries.push({ id, path: filePath });
    } catch (error) {
      summary.failedMs += performance.now() - opened;
      logFileFailure('scan', filePath, error);
      summary.failed += 1;
      if (summary.failures.length < MAX_REPORTED_FAILURES) {
        summary.failures.push({ path: filePath, reason: errorText(error) });
      }
    }
  }

  summary.importMs = performance.now() - importStart;
  onProgress({ phase: 'done', processed: files.length, total: files.length, currentFile: '' });
  return summary;
}
