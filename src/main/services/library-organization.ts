/**
 * What happens to the library's files when comics are added or the library is walked again: the
 * library organization (moving comics into the organized folder, see `library-organizer.ts`), the
 * resynchronization with the remembered folders, and the lock that keeps the two from running at
 * once. Kept out of the IPC layer, which only calls it, so it runs under Vitest.
 * @module
 */
import { randomUUID } from 'node:crypto';

import type { DataChange } from '../../shared/data-changes';
import { t } from '../../shared/i18n';
import type {
  OrganizationOutcome,
  OrganizeResult,
  ResyncResult,
  ScanProgress,
  UnorganizedCountResult,
} from '../../shared/library';
import type { LibraryOrganization } from '../../shared/settings';
import { errorText } from '../../shared/errors';
import { describeError, logDebug } from '../logging/debug-log';
import type { LibraryFolderRepository } from '../db/library-folder-repository';
import type { LibraryRepository } from '../db/library-repository';
import type { SettingsRepository } from '../db/settings-repository';
import type { ArchiveSummary, CoverState } from '../decoder/protocol';
import { isOnlineOnly } from './cloud-files';
import type { ImageStatsScanner } from './image-stats-scanner';
import { organizeEntries, planOrganization, unorganizedIds, type OrganizationTarget } from './library-organizer';
import { resyncLibrary } from './library-sync';
import { isDirectory, organizedFolderProblem } from './organized-folder';

/** The part of the decoder process these services call: opening a file to count its pages, and dropping a cover. */
export interface LibraryDecoder {
  /** Counts a file's pages and caches its cover. */
  inspect(filePath: string): Promise<ArchiveSummary>;
  /** A book's thumbnail, generated when missing (unless `cachedOnly`); null when it has none. */
  thumbnail(filePath: string, archiveId?: string, cachedOnly?: boolean): Promise<Uint8Array | null>;
  /** Where a book's cover stands (has one, failed before, missing), without reading it nor opening the book. */
  coverState(filePath: string): Promise<CoverState>;
  /** Deletes a book's cached thumbnail. */
  removeThumbnail(filePath: string): Promise<void>;
}

/** Announces a write to every window (`data:changed`); what the IPC layer passes as `notify`. */
export type LibraryNotifier = (change: DataChange) => void;

/** What can hold the {@link LibraryRunLock}. */
export type LibraryRun = 'resync' | 'organize' | 'add' | 'cleanup' | 'convert' | 'folders' | 'remove' | 'data' | 'merge';

/**
 * Lets one long run over the library files at a time (a resynchronization, adding a file or a folder,
 * organizing, cleaning or converting the books, removing a selection, clearing or importing the library's
 * data): moving or rewriting files while a walk registers them could register a file twice, or recreate one
 * that just moved, and a walk running while the library is cleared would add back the books just removed.
 *
 * It is also how a run is stopped: each run gets its own `AbortSignal` from {@link LibraryRunLock.tryStart}
 * and checks it between two items (a book, a folder), never inside one, so a move, rewrite or conversion
 * always finishes; {@link LibraryRunLock.cancel} aborts it, whichever run holds the lock.
 */
export interface LibraryRunLock {
  /**
   * Takes the lock for `run` and returns the signal that {@link cancel} aborts, which the run checks between
   * two items; null when another run holds the lock.
   */
  tryStart(run: LibraryRun): AbortSignal | null;
  /** Releases the lock (and forgets the run's signal). */
  end(): void;
  /** Asks the run holding the lock to stop before its next item; false when no run holds it or it was already asked. */
  cancel(): boolean;
  /** Whether a run holds the lock. */
  busy(): boolean;
  /** How many runs have taken the lock so far: tells whether one started since it was last read. */
  runs(): number;
  /** Resolves when the lock is released (at once when free); another run may have taken it by then. */
  whenIdle(): Promise<void>;
  /** The translated refusal for a run that couldn't start. */
  busyMessage(): string;
}

/** A free {@link LibraryRunLock}; one is shared by the organizer and the resynchronizer. */
export function createLibraryRunLock(): LibraryRunLock {
  let holder: LibraryRun | null = null;
  let controller: AbortController | null = null;
  let taken = 0;
  const waiting: (() => void)[] = [];
  return {
    tryStart(run) {
      if (holder) return null;
      holder = run;
      taken += 1;
      controller = new AbortController();
      logDebug('info', 'main', `run started: ${run}`);
      return controller.signal;
    },
    end() {
      if (holder) logDebug('info', 'main', `run ended: ${holder}${controller?.signal.aborted ? ' (stopped)' : ''}`);
      holder = null;
      controller = null;
      for (const resolve of waiting.splice(0)) resolve();
    },
    busy() {
      return holder !== null;
    },
    runs() {
      return taken;
    },
    whenIdle() {
      return holder === null ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve));
    },
    cancel() {
      if (!controller || controller.signal.aborted) return false;
      controller.abort();
      return true;
    },
    busyMessage() {
      if (holder === 'resync') return t('errors:library.resyncRunning');
      if (holder === 'folders') return t('errors:library.foldersRunning');
      if (holder === 'convert') return t('errors:library.convertRunning');
      if (holder === 'remove') return t('errors:library.removeRunning');
      if (holder === 'data') return t('errors:library.dataRunning');
      if (holder === 'merge') return t('errors:library.mergeRunning');
      return holder === 'cleanup' ? t('errors:library.cleanupRunning') : t('errors:library.organizeRunning');
    },
  };
}

/** The library organization (`AppSettings.libraryOrganization`) as the handlers use it; built once in `main.ts`. */
export interface LibraryOrganizer {
  /**
   * The folders a resynchronization walks: the remembered ones, plus the organized folder when the
   * organization is on (so a comic dropped there by hand is found, then moved into place).
   */
  watchedFolders(folders: string[]): string[];
  /**
   * Applies the organization to the comics an addition just brought in (see `planOrganization`):
   * moves those to move now and keeps the others behind a token for `organize()`.
   */
  afterAdd(added: { id: string; path: string }[]): Promise<OrganizationOutcome>;
  /** Moves the comics an earlier `afterAdd()` offered, as the user accepted. A token works once. Holds the `lock`, which can stop it like `organizeAll()`. */
  organize(token: string): Promise<OrganizeResult>;
  /** How many library comics aren't in their place in the organized folder yet (an error when the organization is off or its folder unreachable). */
  countUnorganized(): Promise<UnorganizedCountResult>;
  /**
   * Moves every library comic not in its place yet into the organized folder, one at a time,
   * reporting each through `onProgress`. Holds the `lock`, like a resynchronization; `lock.cancel()`
   * stops it before its next comic, with `cancelled` set (the comics moved stay moved and are announced).
   */
  organizeAll(onProgress?: (progress: ScanProgress) => void): Promise<OrganizeResult>;
  /** The lock shared with the resynchronizer. */
  lock: LibraryRunLock;
}

/** How many offers `createLibraryOrganizer` remembers; an older token expires. */
const MAX_PENDING_OFFERS = 20;

/** The outcome of an addition the organization had nothing to do with. */
export const NOTHING_ORGANIZED: OrganizationOutcome = { moved: 0, failed: 0, pending: null };

/** Builds the organizer, built once in `main.ts` and shared by the IPC handlers and the resynchronizer. */
export function createLibraryOrganizer(
  repo: LibraryRepository,
  settings: SettingsRepository,
  decoder: LibraryDecoder,
  notify: LibraryNotifier,
): LibraryOrganizer {
  // Token → ids of the comics offered. The renderer only ever holds the token, never a path or a
  // list it could make up.
  const offers = new Map<string, string[]>();
  const lock = createLibraryRunLock();

  /**
   * The organization mode and the target every run of this organizer moves comics to, from the
   * settings of the moment. One object for all of them, so a new `OrganizationTarget` field can't
   * be left out of one run.
   */
  const current = (): { mode: LibraryOrganization; target: OrganizationTarget } => {
    const {
      libraryOrganization: mode,
      libraryOrganizationFolder: root,
      libraryStructure: structure,
      libraryFileName: fileName,
      libraryIgnoreArticles: ignoreArticles,
      libraryArticles,
      libraryVolumePrefix: volumePrefix,
      libraryVolumePrefixNumericOnly: prefixNumericOnly,
    } = settings.getAll();
    return {
      mode,
      target: { root, structure, fileName, articles: ignoreArticles ? libraryArticles : [], volumePrefix, prefixNumericOnly },
    };
  };

  /** The organized folder when the organization is on and its folder is there, else the error to return. */
  const usableRoot = async (): Promise<{ target: OrganizationTarget } | { status: 'error'; message: string }> => {
    const { mode, target } = current();
    const problem = await organizedFolderProblem(mode, target.root);
    return problem === null ? { target } : { status: 'error', message: problem };
  };

  const move = async (
    target: OrganizationTarget,
    ids: string[],
    // The view of the library the run works on, taken when it starts.
    library: LibraryRepository,
    onProgress?: (processed: number, total: number, file: string) => void,
    signal?: AbortSignal,
  ) => {
    const summary = await organizeEntries(library, target, ids, onProgress, signal);
    // The comics of a folder renamed to a new letter case changed path too.
    const changed = [...summary.moved, ...summary.relocated];
    if (changed.length > 0) {
      notify({ scope: 'library' });
      // Covers are cached by path: the old ones are useless, the new ones come back on demand.
      await Promise.all(changed.map((entry) => decoder.removeThumbnail(entry.from).catch(() => undefined)));
    }
    return { moved: summary.moved.length, failed: summary.failed, cancelled: summary.cancelled };
  };

  return {
    watchedFolders(folders) {
      const {
        mode,
        target: { root },
      } = current();
      return mode === 'off' || root === '' || folders.includes(root) ? folders : [...folders, root];
    },

    async afterAdd(added) {
      const { mode, target } = current();
      const { root } = target;
      const plan = planOrganization(mode, root, added);
      if (plan.now.length === 0 && plan.offer.length === 0) return NOTHING_ORGANIZED;
      if (!(await isDirectory(root))) {
        // An unplugged drive: nothing moves, and offering would only fail again.
        return { moved: 0, failed: plan.now.length + plan.offer.length, pending: null };
      }
      // Part of an addition or a resynchronization, which decided before this point whether to go on: not stopped here.
      const { moved, failed } = await move(target, plan.now, repo.unrestricted());
      if (plan.offer.length === 0) return { moved, failed, pending: null };

      const token = randomUUID();
      offers.set(token, plan.offer);
      for (const oldest of offers.keys()) {
        if (offers.size <= MAX_PENDING_OFFERS) break;
        offers.delete(oldest);
      }
      return { moved, failed, pending: { token, count: plan.offer.length, folder: root } };
    },

    async organize(token) {
      const ids = offers.get(token);
      if (!ids) return { status: 'error', message: t('errors:library.organizationExpired') };
      const usable = await usableRoot();
      if (!('target' in usable)) return usable;
      // The offer is kept when another run holds the lock: the user can accept it again.
      const signal = lock.tryStart('organize');
      if (!signal) return { status: 'error', message: lock.busyMessage() };
      try {
        offers.delete(token);
        return { status: 'ok', ...(await move(usable.target, ids, repo.pinned(), undefined, signal)) };
      } finally {
        lock.end();
      }
    },

    async countUnorganized() {
      const usable = await usableRoot();
      if (!('target' in usable)) return usable;
      return { status: 'ok', count: unorganizedIds(repo, usable.target).length, folder: usable.target.root };
    },

    async organizeAll(onProgress = () => undefined) {
      const usable = await usableRoot();
      if (!('target' in usable)) return usable;
      const signal = lock.tryStart('organize');
      if (!signal) return { status: 'error', message: lock.busyMessage() };
      try {
        const library = repo.pinned();
        const ids = unorganizedIds(library, usable.target);
        const result = await move(
          usable.target,
          ids,
          library,
          (processed, total, currentFile) => onProgress({ phase: 'importing', processed, total, currentFile }),
          signal,
        );
        return { status: 'ok', ...result };
      } finally {
        onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '' });
        lock.end();
      }
    },

    lock,
  };
}

/** How one resynchronization differs from the one the user starts. */
export interface ResyncOptions {
  /** False for the run started at launch (ADR 0039): nothing is removed. True by default. */
  removeMissing?: boolean;
  /**
   * Given the absolute path of every comic the walks saw, once the run is complete (organization included)
   * and while it still holds the lock. Not called for a run refused, stopped or failed. The paths are those of
   * the walk: a comic the organization moved afterwards is listed where it was.
   */
  onWalked?: (files: ReadonlySet<string>) => void;
}

/** Everything a resynchronization needs; built once in `main.ts`. */
export interface Resynchronizer {
  /**
   * Walks the library's folders again (new comics added, comics whose file is gone removed), stores
   * the date in `lastResyncAt` and tells the views. Only one runs at a time: a call during another
   * one resolves to an error result. With `removeMissing` false (the run started at launch, ADR 0039)
   * nothing is removed: the missing files are offered to the user by `MissingFilesCheck`.
   */
  run(onProgress?: (progress: ScanProgress) => void, options?: ResyncOptions): Promise<ResyncResult>;
  /**
   * Stops the run in progress between two files (through the shared lock, see `LibraryRunLock.cancel()`);
   * it then resolves with `cancelled`, keeping what it did. False when no resynchronization is running.
   */
  cancel(): boolean;
  /**
   * The last progress of the run in progress, null when none runs: what a window that loads during a
   * resynchronization (the one started at launch) shows before the next progress arrives.
   */
  progress(): ScanProgress | null;
}

/** Builds the resynchronizer, built once in `main.ts`; it takes the organizer's lock. */
export function createResynchronizer(
  repo: LibraryRepository,
  folders: LibraryFolderRepository,
  settings: SettingsRepository,
  decoder: LibraryDecoder,
  notify: LibraryNotifier,
  imageScanner: ImageStatsScanner,
  organizer: LibraryOrganizer,
  // Who the run is for: the date is the user's who started it, not whoever is active at the end.
  activeUser: () => string = () => '',
): Resynchronizer {
  // Whether a resynchronization holds the lock, so that `cancel()` stops only a resynchronization.
  let running = false;
  let latest: ScanProgress | null = null;
  return {
    async run(onProgress = () => undefined, { removeMissing = true, onWalked } = {}) {
      const signal = organizer.lock.tryStart('resync');
      if (!signal) return { status: 'error', message: organizer.lock.busyMessage() };
      running = true;
      const started = performance.now();
      // The books without a cover, each checked for a cloud placeholder, for the debug log.
      const cloud = { books: 0, ms: 0 };
      const report = (progress: ScanProgress) => {
        latest = progress.phase === 'done' ? null : progress;
        onProgress(progress);
      };
      try {
        // Inside the `try`: it reads the database, and the lock must be released if that fails.
        const startedBy = activeUser();
        // Read once, for the user who started the run: a switch of user meanwhile doesn't change the walk.
        const settingsOfRun = settings.getAll();
        const summary = await resyncLibrary(
          // The walk and what follows cover the books of the user who started it.
          repo.pinned(),
          organizer.watchedFolders(folders.list()),
          report,
          (filePath) => decoder.inspect(filePath),
          // Asked of every book: a cover already there, or one that failed from this very file, costs a few
          // `stat`s; only a missing one is worth checking for a cloud placeholder (an `attrib` process on
          // Windows), which isn't read.
          async (filePath) => {
            if ((await decoder.coverState(filePath)) !== 'missing') return false;
            const checkStart = performance.now();
            const onlineOnly = await isOnlineOnly(filePath);
            cloud.books += 1;
            cloud.ms += performance.now() - checkStart;
            return !onlineOnly && (await decoder.thumbnail(filePath)) !== null;
          },
          settingsOfRun.libraryWriteNfo,
          signal,
          settingsOfRun.ignoreHiddenFolders,
          removeMissing,
        );
        // The user switched meanwhile: the date is now another user's setting, and the run's additions are left where they are.
        // A stopped run is not a resynchronization: no date, and nothing moved after the user asked to stop.
        const sameUser = activeUser() === startedBy;
        const complete = sameUser && !summary.cancelled;
        let organization = NOTHING_ORGANIZED;
        if (complete) {
          const organizeStart = performance.now();
          organization = await organizer.afterAdd(summary.addedEntries);
          const ms = Math.round(performance.now() - organizeStart);
          logDebug('info', 'main', `resync organization: ${ms} ms, books=${summary.addedEntries.length}`);
        }
        const finishedAt = new Date().toISOString();
        if (complete) settings.set('lastResyncAt', finishedAt);

        notify({ scope: 'library' });
        if (complete) notify({ scope: 'settings', values: { lastResyncAt: finishedAt } });
        void imageScanner.kick();
        if (summary.removed > 0) {
          // The removed books left the reading lists they were in, and their covers are useless.
          notify({ scope: 'readingLists' });
          await Promise.all(summary.removedEntries.map((entry) => decoder.removeThumbnail(entry.path).catch(() => undefined)));
        }
        if (!summary.cancelled) onWalked?.(summary.walkedFiles);
        return {
          status: 'ok',
          added: summary.added,
          removed: summary.removed,
          failed: summary.failed,
          failures: summary.failures,
          unreachable: summary.unreachable,
          nfoWritten: summary.nfoWritten,
          coversExtracted: summary.coversExtracted,
          finishedAt,
          cancelled: summary.cancelled,
          organization,
        };
      } catch (error) {
        logDebug('error', 'main', `resynchronization failed: ${describeError(error)}`);
        return { status: 'error', message: errorText(error) };
      } finally {
        running = false;
        latest = null;
        logDebug('info', 'main', `resync cover cloud checks: ${Math.round(cloud.ms)} ms, books=${cloud.books}`);
        logDebug('info', 'main', `resync total: ${Math.round(performance.now() - started)} ms${signal.aborted ? ' (stopped)' : ''}`);
        organizer.lock.end();
      }
    },

    progress() {
      return latest;
    },

    cancel() {
      // Stopped through the lock, like every other run: `library:cancel-run` reaches it too.
      return running && organizer.lock.cancel();
    },
  };
}
