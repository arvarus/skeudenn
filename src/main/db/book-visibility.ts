/**
 * Which books of the library a user sees (ADR 0045): the one place the rule is written.
 * @module
 */
import path from 'node:path';

import { isInside } from '../path-containment';
import { sharedFolderId } from './library-folder-repository';
import { ROOT_PREFIX } from './path-roots';
import { comparableFolderPath } from './schema';
import type { Database } from './connection';

/**
 * The rule that says which books a user sees, as an SQL condition. A hidden book stays in the database with
 * everything attached to it (progress, rating, tags, places in the lists, reading sessions) and comes back
 * when the rule holds again.
 */
export interface BookVisibility {
  /**
   * A condition on `library AS l` and the user's `user_books AS ub` (left joined: it may have no row), with
   * the values of its `?`, true for the books `userId` sees. With `withoutFolders` (library folder ids), true
   * for those they would see after they stopped watching these folders.
   */
  condition(userId: string, withoutFolders?: string[]): { sql: string; params: string[] };
}

/** Every user sees every book: the rule of the tests that don't care about visibility. */
export const EVERY_BOOK: BookVisibility = { condition: () => ({ sql: '1', params: [] }) };

/** Where each library folder is on this machine (`PathRoots`). */
export interface FolderLocations {
  /** This machine's path of folder `id`, or undefined when it has none. */
  get(id: string): string | undefined;
}

/**
 * The rule of the app. A user sees:
 * - the books of the shared organized folder, whether the organization is on or not;
 * - the books of the folders they watch;
 * - the books they added on their own (`user_books.added`);
 * - the books that were outside both kinds of folder when the rule appeared (`library.visible_to_all`, migration 12).
 *
 * A book is "of a folder" by its stored path (`root:<id>/…`), which names one library folder, the deepest
 * holding it: the other folders at the same place as a watched one, or inside it, count as well. "Place" is
 * where the folders are on this machine, or where they were when added: either is enough.
 */
export class FolderBookVisibility implements BookVisibility {
  constructor(
    private readonly db: Database,
    private readonly locations: FolderLocations,
  ) {}

  /**
   * The ids of the library folders whose books `userId` sees: the shared one, those they watch (`without`
   * left out), and those at or inside the same place.
   */
  private folderIds(userId: string, without: string[]): string[] {
    const folders = this.db.prepare('SELECT id, path FROM library_folders').all() as unknown as { id: string; path: string }[];
    const chosen = new Set(
      (this.db.prepare('SELECT folder_id FROM user_library_folders WHERE user_id = ?').all(userId) as { folder_id: string }[]).map(
        (row) => row.folder_id,
      ),
    );
    for (const id of without) chosen.delete(id);
    const shared = sharedFolderId(this.db);
    if (shared !== undefined) chosen.add(shared);
    // A folder not located on this machine is placed where it was when added.
    const located = (folder: { id: string; path: string }) => path.resolve(this.locations.get(folder.id) ?? folder.path);
    const containers = folders.filter((folder) => chosen.has(folder.id));
    const atOrInside = (container: { id: string; path: string }, folder: { id: string; path: string }) => {
      const [outer, inner] = [located(container), located(folder)];
      if (path.relative(outer, inner) === '' || isInside(outer, inner)) return true;
      // A folder relocated away from its parent, or not located here: as recorded.
      return `${comparableFolderPath(folder.path)}/`.startsWith(`${comparableFolderPath(container.path)}/`);
    };
    return folders
      .filter((folder) => chosen.has(folder.id) || containers.some((container) => atOrInside(container, folder)))
      .map((folder) => folder.id);
  }

  condition(userId: string, withoutFolders: string[] = []): { sql: string; params: string[] } {
    // The id is what stands between `root:` and the first `/`.
    const prefix = ROOT_PREFIX.length;
    return {
      sql: `(l.visible_to_all <> 0 OR COALESCE(ub.added, 0) <> 0
        OR (substr(l.path, 1, ${prefix}) = '${ROOT_PREFIX}'
          AND substr(l.path, ${prefix + 1}, instr(substr(l.path, ${prefix + 1}), '/') - 1) IN (SELECT value FROM json_each(?))))`,
      params: [JSON.stringify(this.folderIds(userId, withoutFolders))],
    };
  }
}
