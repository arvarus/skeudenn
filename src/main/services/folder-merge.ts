/**
 * Merging the books of a folder copied into the organized folder into their copies (ADR 0046): the entries of
 * the old folder hold what is personal (progress, ratings, tags, lists, reading time), the copies are the files
 * read from now on. Only the database changes, no file is touched. Free of Electron, so it runs under Vitest.
 * @module
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { BackupResult } from '../../shared/data';
import { t } from '../../shared/i18n';
import type {
  MergeAnalysisResult,
  MergeFolderResult,
  MergeFoldersResult,
  ScanProgress,
} from '../../shared/library';
import { errorText } from '../../shared/errors';
import type { FolderRecord, LibraryFolderRepository } from '../db/library-folder-repository';
import type { LibraryRepository, MergeFile, MergePair } from '../db/library-repository';
import { ROOT_PREFIX } from '../db/path-roots';
import type { SettingsRepository } from '../db/settings-repository';
import { describeError, logDebug } from '../logging/debug-log';
import { isInside } from '../path-containment';
import type { LibraryNotifier, LibraryRunLock } from './library-organization';
import { findMissingFiles, type MissingFilesFs } from './missing-files';
import { organizedFolderProblem } from './organized-folder';

/** At most this many books per transaction. */
const BATCH_SIZE = 100;
/** A transaction is committed, and the event loop given back, after this long. */
const BATCH_MS = 200;
/** How many analyses are remembered; an older token expires. */
const MAX_ANALYSES = 5;

/** A side of the merge: the folders it is made of (by id) and where its top one is. */
export interface MergeSide {
  ids: ReadonlySet<string>;
  location: string;
}

/** What the comparison of the two folders found. */
export interface CopyMatches {
  /** The books of the old folder with exactly one copy, and that copy with exactly one original. */
  pairs: MergePair[];
  /** The books of the old folder with no copy (a book of unknown size has none). */
  unmatched: number;
  /** The books of the old folder that could match several books, or share their only copy. */
  ambiguous: number;
}

/** {@link CopyMatches} once the copies whose file is gone are left out. */
interface Comparison extends CopyMatches {
  /** The books of the old folder whose copies all lack their file (not counted in `unmatched`). */
  missing: number;
}

/** Whether a book's file is inside one of the folders of `side`, by its stored form or by its path here. */
export function isUnder(side: MergeSide, file: Pick<MergeFile, 'path' | 'storedPath'>): boolean {
  for (const id of side.ids) {
    if (file.storedPath.startsWith(`${ROOT_PREFIX}${id}/`)) return true;
  }
  // A folder not located here leaves its books in their stored form, which is no path of this machine.
  return path.isAbsolute(file.path) && isInside(side.location, file.path);
}

/** The file name and size two copies of a book share; null when the size is unknown. */
function copyKey(file: MergeFile): string | null {
  if (file.fileSize <= 0) return null;
  const name = path.basename(file.path).normalize('NFC').toLowerCase();
  return `${file.fileSize}/${name}`;
}

/**
 * Pairs the books of `old` with those of `copies`: same file name (case ignored) and same size, one to one.
 * Anything else is left out and counted.
 */
export function matchCopies(old: readonly MergeFile[], copies: readonly MergeFile[]): CopyMatches {
  const group = (files: readonly MergeFile[]) => {
    const groups = new Map<string, MergeFile[]>();
    for (const file of files) {
      const key = copyKey(file);
      if (key === null) continue;
      const list = groups.get(key);
      if (list) list.push(file);
      else groups.set(key, [file]);
    }
    return groups;
  };
  const originals = group(old);
  const candidates = group(copies);
  const matches: CopyMatches = { pairs: [], unmatched: 0, ambiguous: 0 };
  for (const file of old) {
    const key = copyKey(file);
    const found = key === null ? undefined : candidates.get(key);
    if (key === null || found === undefined) matches.unmatched++;
    else if (found.length > 1 || (originals.get(key)?.length ?? 0) > 1) matches.ambiguous++;
    else matches.pairs.push({ keepId: found[0].id, dropId: file.id });
  }
  return matches;
}

/** The part of the decoder process the merge calls. */
export interface MergeDecoder {
  /** Deletes the cached thumbnails of the files that aren't in `paths`. */
  pruneThumbnails(paths: string[]): Promise<unknown>;
}

/** What {@link createFolderMerger} works with. */
export interface FolderMergerDependencies {
  repo: LibraryRepository;
  folders: LibraryFolderRepository;
  settings: SettingsRepository;
  decoder: MergeDecoder;
  notify: LibraryNotifier;
  lock: LibraryRunLock;
  /** Copies the database (`runBackup()`): the merge can't be undone otherwise. */
  backup: () => Promise<BackupResult>;
  /** Compacts the database (`VACUUM`). Synchronous. */
  compact: () => void;
  /** How the copies are looked for on disk (listings and `stat` only); Node's by default. */
  fs?: MissingFilesFs;
  /** Gives the event loop back between two batches. */
  pause?: () => Promise<void>;
  /** Books per transaction. */
  batchSize?: number;
}

/** The merge as the handlers use it; built once in `main.ts`. */
export interface FolderMerger {
  /** The old folders that have books to merge. An error when the organized library is off. */
  folders(): MergeFoldersResult;
  /**
   * Compares the books of the folder `folderId` with those of the organized folder whose file is there, writing
   * nothing. An error when the organized folder is unreachable.
   */
  analyze(folderId: string): Promise<MergeAnalysisResult>;
  /**
   * Merges the pairs of an analysis that still hold, after a backup of the database. Holds the shared lock,
   * whose `cancel()` stops it before its next book; a token works once.
   */
  merge(token: string, onProgress?: (progress: ScanProgress) => void): Promise<MergeFolderResult>;
}

/** The two sides of the merge of one folder. */
interface Sides {
  old: MergeSide;
  organized: MergeSide;
}

const samePlace = (a: string, b: string) => path.relative(a, b) === '';
const within = (folder: string, other: string) => samePlace(folder, other) || isInside(folder, other);

/** Builds the merger around the library. */
export function createFolderMerger({
  repo,
  folders,
  settings,
  decoder,
  notify,
  lock,
  backup,
  compact,
  fs,
  pause = () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  batchSize = BATCH_SIZE,
}: FolderMergerDependencies): FolderMerger {
  const analyses = new Map<string, { folderId: string; pairs: MergePair[] }>();

  /** The organized folder, when the organization is on and has one. */
  const organizedRecord = (records: readonly FolderRecord[]): FolderRecord | null => {
    if (settings.getAll().libraryOrganization === 'off') return null;
    const id = folders.organizedId();
    return records.find((record) => record.id === id) ?? null;
  };

  /** The ids of `top` and of the folders at the same place or inside it. */
  const idsIn = (records: readonly FolderRecord[], top: FolderRecord) =>
    new Set(records.filter((record) => record.id === top.id || within(top.location, record.location)).map((r) => r.id));

  /** The sides for the old folder `folder`; null when it is the organized folder or inside it. */
  const sidesOf = (records: readonly FolderRecord[], organized: FolderRecord, folder: FolderRecord): Sides | null => {
    if (folder.id === organized.id || within(organized.location, folder.location)) return null;
    const organizedIds = idsIn(records, organized);
    const oldIds = new Set([...idsIn(records, folder)].filter((id) => !organizedIds.has(id)));
    return {
      old: { ids: oldIds, location: folder.location },
      organized: { ids: organizedIds, location: organized.location },
    };
  };

  const oldBooks = (sides: Sides, files: readonly MergeFile[]) =>
    files.filter((file) => isUnder(sides.old, file) && !isUnder(sides.organized, file));

  /** The sides of the folder `folderId` as things stand now, or the translated reason there are none. */
  const resolve = (folderId: string): { sides: Sides } | { error: string } => {
    const records = folders.records();
    const organized = organizedRecord(records);
    if (!organized) return { error: t('errors:library.organizationOff') };
    const folder = records.find((record) => record.id === folderId);
    const sides = folder ? sidesOf(records, organized, folder) : null;
    return sides ? { sides } : { error: t('errors:library.unknownFolder') };
  };

  /** Why the organized folder can't be looked into, translated; null when it can. */
  const problem = () => {
    const { libraryOrganization, libraryOrganizationFolder } = settings.getAll();
    return organizedFolderProblem(libraryOrganization, libraryOrganizationFolder);
  };

  const compare = async (sides: Sides): Promise<Comparison> => {
    const files = repo.mergeFiles();
    const old = oldBooks(sides, files);
    const wanted = new Set(old.map(copyKey));
    const copies = files.filter((file) => {
      const key = copyKey(file);
      return key !== null && wanted.has(key) && isUnder(sides.organized, file);
    });
    // A copy whose file is gone would take the user's data away from the file still there.
    const gone = await findMissingFiles(copies, fs);
    const present = copies.filter((file) => !gone.has(file.id) && !file.path.startsWith(ROOT_PREFIX));
    const recorded = new Set(copies.map(copyKey));
    const found = new Set(present.map(copyKey));
    const missing = old.filter((file) => {
      const key = copyKey(file);
      return key !== null && recorded.has(key) && !found.has(key);
    }).length;
    const matches = matchCopies(old, present);
    return { ...matches, unmatched: matches.unmatched - missing, missing };
  };

  /**
   * Every user who watched the old folder, or one inside it, keeps seeing the books they saw there, as books
   * they added; the folder is then watched by nobody, so a resynchronization doesn't add the merged files back.
   * Runs in the transaction of the first merges: either both happen or neither.
   */
  const release = (sides: Sides) => {
    const records = folders.records();
    const files = oldBooks(sides, repo.mergeFiles());
    for (const { userId, folderId } of folders.watches()) {
      const record = records.find((candidate) => candidate.id === folderId);
      if (!record || !sides.old.ids.has(folderId)) continue;
      const watched = { ids: idsIn(records, record), location: record.location };
      for (const file of files) {
        if (isUnder(watched, file)) repo.claim(file.id, userId);
      }
    }
    folders.unwatchForEveryone([...sides.old.ids]);
  };

  /** What follows the merges: the counts, the thumbnails, the compaction. */
  const finish = (sides: Sides, merged: number) => {
    const remaining = oldBooks(sides, repo.mergeFiles()).length;
    let stillWalked = false;
    let compactionFailed = false;
    if (merged > 0) {
      const watched = new Set(folders.watches().map((watch) => watch.folderId));
      stillWalked = folders
        .records()
        .some((record) => watched.has(record.id) && isInside(record.location, sides.old.location));
      // Their files stay, but their cached covers belong to no book any more.
      void decoder.pruneThumbnails(repo.paths()).catch(() => undefined);
      try {
        compact();
      } catch (error) {
        compactionFailed = true;
        logDebug('warn', 'main', `could not compact the database: ${describeError(error)}`);
      }
    }
    return { remaining, unwatched: merged > 0, stillWalked, compactionFailed };
  };

  const failed = (merged: number, error: unknown): MergeFolderResult => {
    logDebug('warn', 'main', `merge of a copied folder failed: ${describeError(error)}`);
    const key = merged > 0 ? 'errors:library.mergeFailedUnwatched' : 'errors:library.mergeFailed';
    return { status: 'error', message: t(key, { count: merged, message: errorText(error) }) };
  };

  return {
    folders() {
      const records = folders.records();
      const organized = organizedRecord(records);
      if (!organized) return { status: 'error', message: t('errors:library.organizationOff') };
      const files = repo.mergeFiles();
      const listed: { id: string; path: string; books: number }[] = [];
      for (const record of records) {
        // Two records of one place (a database used on several machines) are one folder.
        if (listed.some((other) => samePlace(other.path, record.location))) continue;
        const sides = sidesOf(records, organized, record);
        if (!sides) continue;
        const books = oldBooks(sides, files).length;
        if (books > 0) listed.push({ id: record.id, path: record.location, books });
      }
      return { status: 'ok', folders: listed };
    },

    async analyze(folderId) {
      const resolved = resolve(folderId);
      if ('error' in resolved) return { status: 'error', message: resolved.error };
      const refusal = await problem();
      if (refusal) return { status: 'error', message: refusal };
      const { pairs, unmatched, ambiguous, missing } = await compare(resolved.sides);
      const token = randomUUID();
      analyses.set(token, { folderId, pairs });
      if (analyses.size > MAX_ANALYSES) analyses.delete(analyses.keys().next().value as string);
      return { status: 'ok', token, matched: pairs.length, unmatched, ambiguous, missing };
    },

    async merge(token, onProgress = () => undefined) {
      const signal = lock.tryStart('merge');
      if (!signal) return { status: 'error', message: lock.busyMessage() };
      let merged = 0;
      try {
        const analysis = analyses.get(token);
        analyses.delete(token);
        if (!analysis) return { status: 'error', message: t('errors:library.mergeExpired') };
        const before = resolve(analysis.folderId);
        if ('error' in before) return { status: 'error', message: before.error };
        const refusal = await problem();
        if (refusal) return { status: 'error', message: refusal };

        const copy = await backup();
        if (copy.status === 'error') {
          return { status: 'error', message: t('errors:library.mergeNoBackup', { message: copy.message }) };
        }

        // Looked at again: only the pairs of the analysis that still hold are merged.
        const resolved = resolve(analysis.folderId);
        if ('error' in resolved) return { status: 'error', message: resolved.error };
        const { sides } = resolved;
        const holding = new Set((await compare(sides)).pairs.map((pair) => `${pair.keepId} ${pair.dropId}`));
        const pairs = analysis.pairs.filter((pair) => holding.has(`${pair.keepId} ${pair.dropId}`));
        // Progress names the copies: unlike an old book, every user sees the organized folder.
        const files = new Map(repo.mergeFiles().map((file) => [file.id, file.path]));

        let next = 0;
        let failure: { error: unknown } | null = null;
        while (next < pairs.length && !signal.aborted) {
          onProgress({
            phase: 'importing',
            processed: next,
            total: pairs.length,
            currentFile: files.get(pairs[next].keepId) ?? '',
          });
          await pause();
          if (signal.aborted) break;
          const started = performance.now();
          let count = 0;
          try {
            const batch = repo.mergeBatch(
              pairs,
              next,
              () => !signal.aborted && ++count < batchSize && performance.now() - started < BATCH_MS,
              merged === 0 ? () => release(sides) : undefined,
            );
            next = batch.next;
            merged += batch.merged.length;
          } catch (error) {
            failure = { error };
            break;
          }
        }
        const cancelled = failure === null && next < pairs.length;
        if (failure) return failed(merged, failure.error);
        return { status: 'ok', merged, cancelled, ...finish(sides, merged) };
      } catch (error) {
        return failed(merged, error);
      } finally {
        // The batches committed stay, whatever happened next.
        if (merged > 0) {
          notify({ scope: 'library' });
          notify({ scope: 'readingLists' });
        }
        onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '' });
        lock.end();
      }
    },
  };
}
