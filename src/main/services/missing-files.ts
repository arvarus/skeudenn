/**
 * The books whose file is missing, looked for at start-up and offered for removal (ADR 0039). Nothing
 * here reads a file: only `stat` and directory listings are used, which don't download a cloud
 * placeholder. Removing a missing book touches the database and the local thumbnail cache only.
 * @module
 */
import { randomUUID } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { DataChange } from '../../shared/data-changes';
import { t } from '../../shared/i18n';
import type { MissingBook, MissingFileKind, MissingFiles, RemoveMissingResult } from '../../shared/library';
import type { LibraryRepository } from '../db/library-repository';
import { ROOT_PREFIX } from '../db/path-roots';
import { logDebug } from '../logging/debug-log';
import type { LibraryRunLock } from './library-organization';
import type { RemovalDecoder } from './library-removal';

/** The only filesystem calls of the detection: none of them reads a file's content. */
export interface MissingFilesFs {
  /** Rejects with the system error when the path can't be reached. */
  stat(filePath: string): Promise<unknown>;
  /** The entries of a directory, with whether each is a symbolic link. */
  readdir(directory: string): Promise<DirectoryItem[]>;
}

/** One entry of a directory listing, as Node's `Dirent` gives it. */
export interface DirectoryItem {
  /** Its name, without the directory. */
  name: string;
  /** Whether it is a link, whose target may be gone. */
  isSymbolicLink(): boolean;
}

const nodeFs: MissingFilesFs = {
  stat: (filePath) => stat(filePath),
  readdir: (directory) => readdir(directory, { withFileTypes: true }),
};

/**
 * Directories looked into at once. Low on purpose: an unreachable share blocks a thread of Node's small
 * pool for a long time, and the rest of the main process needs the others.
 */
const CONCURRENCY = 2;

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * Which of `entries` have no reachable file, by id; a present file is never in the answer.
 *
 * - `deleted`: `stat` says `ENOENT` while the directory that held the file can be listed;
 * - `inaccessible`: that directory is gone or unreadable (unplugged drive, unreachable share), or the file
 *   can't be looked at for another reason (permission, I/O error).
 *
 * A path still in its stored form (`root:…`, a library folder not linked on this machine) is left out.
 * Each directory is listed once, so present files cost nothing each, and a root (drive, share) found dead
 * isn't asked again. An aborted `signal` stops between two directories, with a partial answer.
 */
export async function findMissingFiles(
  entries: readonly { id: string; path: string }[],
  fs: MissingFilesFs = nodeFs,
  signal?: AbortSignal,
): Promise<Map<string, MissingFileKind>> {
  const directories = new Map<string, { id: string; path: string }[]>();
  for (const entry of entries) {
    if (entry.path.startsWith(ROOT_PREFIX)) continue;
    const directory = path.dirname(entry.path);
    const inside = directories.get(directory);
    if (inside) inside.push(entry);
    else directories.set(directory, [entry]);
  }

  const missing = new Map<string, MissingFileKind>();
  const deadRoots = new Set<string>();

  const look = async (directory: string, inside: { id: string; path: string }[]) => {
    const allInaccessible = () => inside.forEach((entry) => missing.set(entry.id, 'inaccessible'));
    const root = path.parse(directory).root;
    if (deadRoots.has(root)) return allInaccessible();

    let names: Map<string, boolean> | null = null;
    try {
      names = new Map((await fs.readdir(directory)).map((item) => [item.name, item.isSymbolicLink()]));
    } catch (error) {
      try {
        await fs.stat(root);
      } catch {
        deadRoots.add(root);
        return allInaccessible();
      }
      // A directory that is gone holds nothing to look at. One that can't be listed may still let its files be seen.
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return allInaccessible();
    }

    for (const entry of inside) {
      // Listed and not a link (whose target may be gone): there.
      if (names?.get(path.basename(entry.path)) === false) continue;
      try {
        await fs.stat(entry.path);
      } catch (error) {
        missing.set(entry.id, names && errorCode(error) === 'ENOENT' ? 'deleted' : 'inaccessible');
      }
    }
  };

  const queue = [...directories];
  const worker = async () => {
    for (let next = queue.pop(); next && !signal?.aborted; next = queue.pop()) {
      await look(...next);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return missing;
}

/** What {@link createMissingFilesCheck} works with. */
export interface MissingFilesDependencies {
  repo: Pick<LibraryRepository, 'files' | 'get' | 'removeMany' | 'pinned'>;
  /** The decoder process, for the thumbnails of the removed books. */
  decoder: RemovalDecoder;
  /** Announces a write to every window. */
  notify: (change: DataChange) => void;
  /** The lock shared with every run over the library files. */
  lock: LibraryRunLock;
  /** Tells the windows that missing books are waiting to be taken. */
  announce: () => void;
  fs?: MissingFilesFs;
}

/** The check for missing files and the removal of what it found; built once in `main.ts`. */
export interface MissingFilesCheck {
  /**
   * Looks for the missing files of the whole library without holding the lock, so that no action of the
   * user is refused meanwhile. It starts once no run holds it, and whenever one ran during the check (it
   * may have been moving or rewriting files) what was found is checked again once it is over. Keeps the
   * result for {@link take} and calls `announce`, unless there is nothing. The books a {@link useWalk} says are
   * there aren't looked at.
   */
  check(): Promise<void>;
  /**
   * Gives the check waiting for the run in progress the absolute paths that run saw on disk, so that it only
   * looks for the other books. To call while the run still holds the lock (`ResyncOptions.onWalked`).
   * Used by that check only, then released; ignored when no check is waiting, and dropped when another run
   * took the lock before the check could look (it may have moved files). A file deleted since it was seen is
   * therefore only found by the next check.
   */
  useWalk(files: ReadonlySet<string>): void;
  /**
   * The books found that the current user sees and that weren't handed out yet, once, to a single window; the
   * others are kept for the user who sees them. Null when nothing is waiting for this one.
   */
  take(): MissingFiles | null;
  /**
   * Removes from the library the books `ids` of the check `token` (other ids are ignored), after looking at
   * each again: one whose path changed or whose file is back stays, as does one offered as deleted that
   * is now inaccessible. Holds the lock (an error, the check still usable, when another run holds it);
   * `lock.cancel()` before the removal leaves everything. No file is touched.
   */
  remove(token: string, ids: string[]): Promise<RemoveMissingResult>;
  /** Stops a check in progress and forgets its result: the app is quitting. */
  dispose(): void;
}

/** Builds the check around the library. */
export function createMissingFilesCheck({
  repo,
  decoder,
  notify,
  lock,
  announce,
  fs = nodeFs,
}: MissingFilesDependencies): MissingFilesCheck {
  const quit = new AbortController();
  /** The books found that no window has yet. */
  let pending = new Map<string, MissingBook>();
  /** Those handed out, under the token of each offer. */
  const offers = new Map<string, Map<string, MissingBook>>();

  /** The checks waiting for a run to end before their first look. */
  let waiting = 0;
  /** What the run being waited for saw on disk, and the count of runs that run is. */
  let walk: { files: ReadonlySet<string>; run: number } | null = null;
  /** The files known to be there, handed out once: none when another run started since. */
  const takeWalk = (): ReadonlySet<string> | null => {
    const files = walk?.run === lock.runs() ? walk.files : null;
    walk = null;
    return files;
  };

  const idle = async () => {
    while (lock.busy()) await lock.whenIdle();
  };

  return {
    async check() {
      waiting += 1;
      await idle();
      waiting -= 1;
      if (quit.signal.aborted) return;
      // Before any read of the database, which may throw: the walk must not wait in memory for a later retry,
      // which would take files deleted meanwhile for present.
      const walked = takeWalk();
      let runs = lock.runs();
      // The user the check is for, whoever is switched to while it looks.
      const library = repo.pinned();
      const files = library.files();
      // Exact paths: a book the walk saw under another spelling, or moved since, is looked at.
      let candidates = walked ? files.filter((entry) => !walked.has(entry.path)) : files;
      const looked = candidates.filter((entry) => !entry.path.startsWith(ROOT_PREFIX)).length;
      const counts = `files=${files.length} walked=${files.length - candidates.length} looked=${looked}`;
      // The time spent looking, without the waits for the runs, for the debug log.
      let spent = 0;
      const look = async () => {
        const since = performance.now();
        const result = await findMissingFiles(candidates, fs, quit.signal);
        spent += performance.now() - since;
        return result;
      };
      let found = await look();
      // A run started meanwhile: a file it was moving looked gone. Once it is over, only what was found is looked at again.
      while (lock.runs() !== runs && !quit.signal.aborted) {
        await idle();
        if (quit.signal.aborted) return;
        runs = lock.runs();
        candidates = candidates.filter((entry) => found.has(entry.id) && library.get(entry.id)?.path === entry.path);
        found = await look();
      }
      if (quit.signal.aborted) return;

      const books = new Map<string, MissingBook>();
      for (const entry of candidates) {
        const kind = found.get(entry.id);
        // A folder relinked meanwhile changes paths without the lock.
        if (kind && library.get(entry.id)?.path === entry.path) books.set(entry.id, { ...entry, kind });
      }
      // It holds no run lock, so this is its only trace in the debug log: counts and duration, never the books.
      const deleted = [...books.values()].filter((book) => book.kind === 'deleted').length;
      logDebug('info', 'main', `missing files check: deleted=${deleted} inaccessible=${books.size - deleted} ${counts} in ${Math.round(spent)} ms`);
      if (books.size === 0) return;
      pending = books;
      offers.clear();
      announce();
    },

    useWalk(files) {
      if (waiting > 0) walk = { files, run: lock.runs() };
    },

    take() {
      // The user may have changed since the check: only the books the one asking sees leave the waiting ones.
      const books = [...pending.values()].filter((book) => repo.get(book.id));
      if (books.length === 0) return null;
      for (const book of books) pending.delete(book.id);
      const token = randomUUID();
      offers.set(token, new Map(books.map((book) => [book.id, book])));
      return { token, books };
    },

    async remove(token, ids) {
      const books = offers.get(token);
      if (!books) return { status: 'error', message: t('errors:library.missingExpired') };
      const signal = lock.tryStart('remove');
      if (!signal) return { status: 'error', message: lock.busyMessage() };
      try {
        const wanted = [...new Set(ids)].flatMap((id) => books.get(id) ?? []);
        const current = wanted.filter((book) => repo.get(book.id)?.path === book.path);
        const found = await findMissingFiles(current, fs, signal);
        if (signal.aborted) return { status: 'cancelled' };
        const removed = current.filter((book) => {
          const kind = found.get(book.id);
          return kind !== undefined && (book.kind === 'inaccessible' || kind === 'deleted');
        });
        const removedIds = removed.map((book) => book.id);
        repo.removeMany(removedIds);
        offers.delete(token);
        if (removedIds.length > 0) {
          notify({ scope: 'library', removed: removedIds });
          // The removed books left the reading lists they were in.
          notify({ scope: 'readingLists' });
          for (const book of removed) void decoder.removeThumbnail(book.path).catch(() => undefined);
        }
        return { status: 'ok', removed: removed.length, kept: wanted.filter((book) => repo.get(book.id)).length };
      } finally {
        lock.end();
      }
    },

    dispose() {
      quit.abort();
      walk = null;
      pending.clear();
      offers.clear();
    },
  };
}
