/**
 * Persistence of the folders added to the library (the `library_folders` table).
 * @module
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { UnlinkedFolder } from '../../shared/library';
import { PathRoots, ROOT_PREFIX } from './path-roots';
import { FIRST_USER_ID } from './schema';
import type { Database } from './connection';
import type { FolderSettingCodec } from './settings-repository';
import { withTransaction } from './transaction';

interface FolderRow {
  id: string;
  path: string;
}

/** A library folder as the merge of a copied folder sees it. */
export interface FolderRecord {
  id: string;
  /** Where it is on this machine, or the path it had when added while it isn't located here. */
  location: string;
}

/** The id of the organized folder every user shares, when one is chosen. */
export function sharedFolderId(db: Database): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'libraryOrganizationFolder'").get() as
    | { value: string }
    | undefined;
  let stored: unknown;
  try {
    stored = row === undefined ? undefined : JSON.parse(row.value);
  } catch {
    return undefined;
  }
  return typeof stored === 'string' && stored.startsWith(ROOT_PREFIX) ? stored.slice(ROOT_PREFIX.length) : undefined;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/**
 * The folders added to the library with "Ajouter des dossiers…" (when they are watched), and the roots the books' paths are
 * stored relative to (see `PathRoots`). The database holds each folder's id and the path it had
 * when added; where it is on *this* machine lives in `roots`. The folders themselves are common
 * (books refer to them), but which of them a resynchronization walks is each user's choice
 * (`user_library_folders`). The organized folder is one of them too, common to every user: the shared
 * setting names it by id (ADR 0043), which is what this class encodes and decodes. Kept in the main
 * process only: the renderer never names a path, it only lists them.
 */
export class LibraryFolderRepository implements FolderSettingCodec {
  constructor(
    private readonly db: Database,
    private readonly roots: PathRoots = new PathRoots(),
    private readonly userId: () => string = () => FIRST_USER_ID,
  ) {}

  private rows(): FolderRow[] {
    return this.db
      .prepare('SELECT id, path FROM library_folders ORDER BY added_at, path')
      .all() as unknown as FolderRow[];
  }

  /**
   * Finds, at start-up, the folders this machine has no path for yet but whose recorded path exists
   * here (the first run after the roots appeared, or a second machine with the same layout), and
   * limits the paths stored from now on to this database's folders (see `PathRoots.limitTo`).
   * Returns true when one was found.
   */
  syncRoots(): boolean {
    let found = false;
    const rows = this.rows();
    for (const row of rows) {
      if (this.roots.get(row.id) !== undefined) continue;
      try {
        if (fs.statSync(row.path).isDirectory()) {
          this.roots.set(row.id, row.path);
          found = true;
        }
      } catch {
        // Not on this machine: it stays unlinked.
      }
    }
    this.roots.limitTo(rows.map((row) => row.id));
    return found;
  }

  /**
   * The folders a resynchronization walks for the active user, in the order they were added, as
   * paths on this machine.
   */
  list(): string[] {
    const watched = this.db
      .prepare(
        `SELECT f.id FROM library_folders f
         JOIN user_library_folders w ON w.folder_id = f.id AND w.user_id = ?
         ORDER BY f.added_at, f.path`,
      )
      .all(this.userId()) as {
      id: string;
    }[];
    return watched.flatMap((row) => {
      const folder = this.roots.get(row.id);
      return folder === undefined ? [] : [folder];
    });
  }

  /**
   * The folders with no path on this machine that the active user watches, and the shared organized
   * folder (marked `shared`) whoever watches it, in the order they were added. Scoped like `list()`: a
   * folder the user stopped watching (`removeById()`, `remove()`) is no longer offered, whatever other
   * users do.
   */
  unlinked(): UnlinkedFolder[] {
    const watched = new Set(
      (
        this.db
          .prepare('SELECT folder_id FROM user_library_folders WHERE user_id = ?')
          .all(this.userId()) as { folder_id: string }[]
      ).map((row) => row.folder_id),
    );
    const shared = sharedFolderId(this.db);
    return this.rows()
      .filter((row) => (watched.has(row.id) || row.id === shared) && this.roots.get(row.id) === undefined)
      .map((row) => (row.id === shared ? { ...row, shared: true } : row));
  }

  /** Every folder the database records, watched or not, in the order they were added. */
  records(): FolderRecord[] {
    return this.rows().map((row) => ({ id: row.id, location: this.roots.get(row.id) ?? row.path }));
  }

  /** The id of the organized folder every user shares, when one is chosen. */
  organizedId(): string | undefined {
    return sharedFolderId(this.db);
  }

  /** The ids of the folders at least one user watches. */
  watchedIds(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT folder_id FROM user_library_folders').all() as { folder_id: string }[];
    return rows.map((row) => row.folder_id);
  }

  /** Who watches which folder, every user included. */
  watches(): { userId: string; folderId: string }[] {
    const rows = this.db.prepare('SELECT user_id, folder_id FROM user_library_folders').all() as {
      user_id: string;
      folder_id: string;
    }[];
    return rows.map((row) => ({ userId: row.user_id, folderId: row.folder_id }));
  }

  /** Stops watching these folders for every user. The folder records are kept (see `remove()`). */
  unwatchForEveryone(ids: readonly string[]): void {
    withTransaction(this.db, () => {
      const unwatch = this.db.prepare('DELETE FROM user_library_folders WHERE folder_id = ?');
      for (const id of ids) unwatch.run(id);
    });
  }

  /** Says where an unlinked folder is on this machine. False when `id` is not a known folder. */
  relink(id: string, folderPath: string): boolean {
    if (!this.rows().some((row) => row.id === id)) return false;
    this.roots.set(id, folderPath);
    return true;
  }

  /** Remembers a folder and watches it for `userId` (the active user by default); one that is already known is only watched again. */
  add(folderPath: string, userId = this.userId()): void {
    this.watch(this.record(folderPath), userId);
  }

  /** The stored form of the organized folder: `root:<folder id>`, recording the folder when it is new. */
  encodeFolder(folderPath: string): string {
    return folderPath === '' ? '' : `${ROOT_PREFIX}${this.record(folderPath)}`;
  }

  /**
   * Where the organized folder is on this machine. While it hasn't been located here, the path it had
   * when added: nothing is found there, as for any missing folder, and `unlinked()` offers to locate it.
   */
  decodeFolder(stored: string): string {
    if (!stored.startsWith(ROOT_PREFIX)) return stored;
    const id = stored.slice(ROOT_PREFIX.length);
    return this.roots.get(id) ?? this.rows().find((row) => row.id === id)?.path ?? '';
  }

  /** The id of the folder at `folderPath`, recording it (and where it is here) when it is new. */
  private record(folderPath: string): string {
    const rows = this.rows();
    const known =
      rows.find((row) => {
        const here = this.roots.get(row.id);
        return here !== undefined && samePath(here, folderPath);
      }) ?? rows.find((row) => row.path === folderPath && this.roots.get(row.id) === undefined);
    if (known) {
      this.roots.set(known.id, folderPath);
      return known.id;
    }
    const id = randomUUID();
    this.roots.set(id, folderPath);
    this.db
      .prepare('INSERT INTO library_folders (id, path, added_at, watched) VALUES (?, ?, ?, 1)')
      .run(id, folderPath, new Date().toISOString());
    return id;
  }

  private watch(folderId: string, userId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO user_library_folders (user_id, folder_id) VALUES (?, ?)')
      .run(userId, folderId);
  }

  /**
   * Stops watching a folder for the active user. Its comics stay in the database, hidden from this user unless
   * another rule shows them (see `BookVisibility`), and the folder itself
   * is kept since their stored paths are relative to it (and other users may watch it).
   */
  remove(folderPath: string): void {
    for (const id of this.idsAt(folderPath)) this.removeById(id);
  }

  /** The ids of the folders located at `folderPath` on this machine: those `remove()` stops watching. */
  idsAt(folderPath: string): string[] {
    return this.rows().flatMap((row) => {
      const here = this.roots.get(row.id);
      return here !== undefined && samePath(here, folderPath) ? [row.id] : [];
    });
  }

  /**
   * Stops watching a folder for the active user, by its id (the way `relink()` names one, since an
   * unlinked folder has no path here). Like `remove()`, it hides the comics from this user unless another
   * rule shows them, and keeps them and the folder record: stored paths are relative to it and other users may
   * watch it. False when the user wasn't watching `id`
   * (unknown folder, or already forgotten).
   */
  removeById(id: string): boolean {
    const { changes } = this.db
      .prepare('DELETE FROM user_library_folders WHERE user_id = ? AND folder_id = ?')
      .run(this.userId(), id);
    return Number(changes) > 0;
  }
}
