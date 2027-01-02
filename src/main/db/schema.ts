/**
 * The SQLite schema as an ordered list of versioned migrations. Kept apart from database.ts, which imports
 * `electron`, so that the repository tests can build their `:memory:` databases with the very
 * same `migrate()` the app runs at startup instead of a hand-maintained copy of the tables.
 * @module
 */
import { randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import type { DatabaseSync } from 'node:sqlite';

import { withTransaction } from './transaction';

/** The user migration 7 creates and hands the existing data to; the same value as `DEFAULT_USER_ID`, frozen here. */
export const FIRST_USER_ID = 'default';

/** The migration that rebuilds `credits`, after which an existing database is worth compacting. */
const CREDITS_REBUILD_VERSION = 13;

/** One step of the schema's history, applied at most once per database. */
interface Migration {
  /** Strictly increasing, starting at 1, without gaps: stored in `PRAGMA user_version` once applied. */
  version: number;
  run: (db: DatabaseSync) => void;
}

/**
 * The schema's history, in order. Never edit or reorder a migration that has shipped: add a new one
 * at the end (a table, an index, a data fix, a column through `addColumnIfMissing()`).
 */
const MIGRATIONS: Migration[] = [
  {
    // Everything that existed before versioning. Idempotent (`IF NOT EXISTS`, `addColumnIfMissing()`),
    // so it is safe both on a fresh database and on an installed one still at `user_version` 0.
    version: 1,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS library (
          id TEXT PRIMARY KEY,
          path TEXT NOT NULL UNIQUE,
          title TEXT NOT NULL,
          page_count INTEGER NOT NULL,
          current_page INTEGER NOT NULL DEFAULT 0,
          added_at TEXT NOT NULL,
          last_opened_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS people (
          id TEXT PRIMARY KEY,
          first_name TEXT NOT NULL COLLATE NOCASE DEFAULT '',
          last_name TEXT NOT NULL COLLATE NOCASE,
          nationality TEXT,
          UNIQUE (first_name, last_name)
        );

        CREATE TABLE IF NOT EXISTS credits (
          library_id TEXT NOT NULL REFERENCES library (id) ON DELETE CASCADE,
          person_id TEXT NOT NULL REFERENCES people (id),
          role TEXT NOT NULL,
          position INTEGER NOT NULL,
          PRIMARY KEY (library_id, person_id, role)
        );

        CREATE TABLE IF NOT EXISTS reading_lists (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS reading_list_items (
          list_id TEXT NOT NULL REFERENCES reading_lists (id) ON DELETE CASCADE,
          library_id TEXT NOT NULL REFERENCES library (id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          PRIMARY KEY (list_id, library_id)
        );
      `);

      // Columns added after the initial release: existing databases need them backfilled.
      addColumnIfMissing(db, 'library', 'file_count', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'library', 'file_size', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'library', 'rating', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'library', 'tags', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing(db, 'library', 'title_locked', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'library', 'series', 'TEXT');
      addColumnIfMissing(db, 'library', 'volume', 'TEXT');
      addColumnIfMissing(db, 'library', 'release_date', 'TEXT');
      addColumnIfMissing(db, 'library', 'language', 'TEXT');
      // Existing lists all get 0: `list()` then falls back to their creation order, as before.
      addColumnIfMissing(db, 'reading_lists', 'position', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    // The author page will list a person's credits: without it, that is a scan of the whole table.
    version: 2,
    run: (db) => {
      db.exec('CREATE INDEX IF NOT EXISTS idx_credits_person_id ON credits (person_id)');
    },
  },
  {
    // The folders the user added to the library, which "Resynchronize" walks again.
    version: 3,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS library_folders (
          path TEXT PRIMARY KEY,
          added_at TEXT NOT NULL
        )
      `);
    },
  },
  {
    // Average size of a book's page images, filled in by the background scan (NULL until measured).
    version: 4,
    run: (db) => {
      addColumnIfMissing(db, 'library', 'avg_page_width', 'INTEGER');
      addColumnIfMissing(db, 'library', 'avg_page_height', 'INTEGER');
    },
  },
  {
    // Reading statistics: when a book was finished, and the time spent reading, kept as history
    // (nothing is derived for the books read before this version).
    version: 5,
    run: (db) => {
      addColumnIfMissing(db, 'library', 'finished_at', 'TEXT');
      db.exec(`
        CREATE TABLE IF NOT EXISTS reading_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          library_id TEXT NOT NULL,
          day TEXT NOT NULL,
          seconds INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_reading_sessions_day ON reading_sessions (day);
      `);
    },
  },
  {
    // The achievements the user has earned, with the moment they were.
    version: 6,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS achievements (
          id TEXT PRIMARY KEY,
          unlocked_at TEXT NOT NULL
        )
      `);
    },
  },
  {
    // Several users on one library: the books, their metadata and the library's organization stay
    // common; what is personal (rating, tags, progress, reading lists, reading history, achievements,
    // settings) moves to per-user tables or gets a `user_id`. Everything that exists becomes the first
    // user's. The columns of `library` that used to hold the personal values (`current_page`, `rating`,
    // `tags`, `finished_at`) are no longer read (SQLite can't drop them without rebuilding the table).
    version: 7,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          nickname TEXT NOT NULL,
          avatar BLOB,
          avatar_type TEXT,
          created_at TEXT NOT NULL,
          last_active_at TEXT NOT NULL DEFAULT ''
        );

        CREATE TABLE IF NOT EXISTS user_books (
          user_id TEXT NOT NULL,
          library_id TEXT NOT NULL,
          current_page INTEGER NOT NULL DEFAULT 0,
          rating INTEGER NOT NULL DEFAULT 0,
          tags TEXT NOT NULL DEFAULT '[]',
          finished_at TEXT,
          last_opened_at TEXT NOT NULL,
          PRIMARY KEY (user_id, library_id)
        );
        CREATE INDEX IF NOT EXISTS idx_user_books_library_id ON user_books (library_id);

        CREATE TABLE IF NOT EXISTS user_settings (
          user_id TEXT NOT NULL,
          key TEXT NOT NULL,
          value TEXT NOT NULL,
          PRIMARY KEY (user_id, key)
        );

        CREATE TABLE IF NOT EXISTS user_achievements (
          user_id TEXT NOT NULL,
          id TEXT NOT NULL,
          unlocked_at TEXT NOT NULL,
          PRIMARY KEY (user_id, id)
        );
      `);
      // Frozen like the rest of the migration: the first user's id, whatever `DEFAULT_USER_ID` becomes.
      addColumnIfMissing(db, 'reading_lists', 'user_id', "TEXT NOT NULL DEFAULT 'default'");
      addColumnIfMissing(db, 'reading_sessions', 'user_id', "TEXT NOT NULL DEFAULT 'default'");
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_reading_lists_user_id ON reading_lists (user_id);
        CREATE INDEX IF NOT EXISTS idx_reading_sessions_user_day ON reading_sessions (user_id, day);
      `);

      const now = new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO users (id, nickname, created_at, last_active_at) VALUES (?, ?, ?, ?)').run(
        FIRST_USER_ID,
        osNickname(),
        now,
        now,
      );
      db.prepare(
        `INSERT OR IGNORE INTO user_books (user_id, library_id, current_page, rating, tags, finished_at, last_opened_at)
         SELECT ?, id, current_page, rating, tags, finished_at, last_opened_at FROM library`,
      ).run(FIRST_USER_ID);
      // Every stored setting is copied: the ones that stay shared are simply read from `settings` from now on.
      db.prepare('INSERT OR IGNORE INTO user_settings (user_id, key, value) SELECT ?, key, value FROM settings').run(
        FIRST_USER_ID,
      );
      db.prepare(
        'INSERT OR IGNORE INTO user_achievements (user_id, id, unlocked_at) SELECT ?, id, unlocked_at FROM achievements',
      ).run(FIRST_USER_ID);
    },
  },
  {
    // Library folders get an id and stop being keyed by their path, which is a machine's: the books
    // under a folder are stored relative to it (`root:<id>/…`) and each machine says where the folder
    // is (see `PathRoots`). A folder the user forgets stays, unwatched, since books refer to it.
    version: 8,
    run: (db) => {
      db.exec(`
        CREATE TABLE library_folders_v8 (
          id TEXT PRIMARY KEY,
          path TEXT NOT NULL,
          added_at TEXT NOT NULL,
          watched INTEGER NOT NULL DEFAULT 1
        );
        INSERT INTO library_folders_v8 (id, path, added_at)
          SELECT lower(hex(randomblob(16))), path, added_at FROM library_folders;
        DROP TABLE library_folders;
        ALTER TABLE library_folders_v8 RENAME TO library_folders;
      `);
    },
  },
  {
    // Which library folders a resynchronization walks becomes each user's choice. The folders stay
    // common (books are stored relative to them); the `watched` column is no longer read. Every
    // existing user keeps watching what was watched.
    version: 9,
    run: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_library_folders (
          user_id TEXT NOT NULL,
          folder_id TEXT NOT NULL,
          PRIMARY KEY (user_id, folder_id)
        );
        INSERT OR IGNORE INTO user_library_folders (user_id, folder_id)
          SELECT u.id, f.id FROM users u, library_folders f WHERE f.watched = 1;
      `);
    },
  },
  {
    // The metadata sources and their API keys become personal (they were shared). Every existing
    // user gets the shared values, which were the live ones, and the shared rows are dropped so an
    // API key doesn't linger where no one reads it.
    version: 10,
    run: (db) => {
      db.exec(`
        INSERT OR REPLACE INTO user_settings (user_id, key, value)
          SELECT u.id, s.key, s.value FROM users u, settings s
          WHERE s.key IN ('comicVineEnabled', 'comicVineApiKey', 'googleBooksEnabled', 'googleBooksApiKey');
        DELETE FROM settings
          WHERE key IN ('comicVineEnabled', 'comicVineApiKey', 'googleBooksEnabled', 'googleBooksApiKey');
      `);
    },
  },
  {
    // The organized folder becomes common to every user (it was personal): the one of the user active
    // last who has one. It is stored as a library folder's id (`root:<id>`, ADR 0043), since the
    // database may be shared between machines. The other users' former folders stay ordinary watched
    // folders of theirs. No file and no book is touched.
    version: 11,
    run: (db) => shareOrganizedFolder(db),
  },
  {
    // A user now sees only some of the books (ADR 0045): `user_books.added` records those they added on
    // their own, and `library.visible_to_all` those every user sees whatever their folders.
    version: 12,
    run: (db) => {
      addColumnIfMissing(db, 'user_books', 'added', 'INTEGER NOT NULL DEFAULT 0');
      // Visible unless said otherwise: a book inserted by an older release into a shared database, which knows
      // nothing of the column, must not be seen by nobody. This release always writes it.
      addColumnIfMissing(db, 'library', 'visible_to_all', 'INTEGER NOT NULL DEFAULT 1');
      hideFolderBooks(db);
    },
  },
  {
    // `credits` is rebuilt keyed by its primary key alone (WITHOUT ROWID), which does away with the separate
    // index behind that key, and `idx_credits_person_id` goes with the old table: no query looks credits up by
    // person (ADR 0047). Foreign keys are enforced, so a credit whose book or person is gone, which no view can
    // reach, would make the copy fail: it is left behind.
    version: CREDITS_REBUILD_VERSION,
    run: (db) => {
      // The unary `+` keeps SQLite from looking `credits` up through its primary key for every pair of a book and
      // a person, instead of reading it once: 16 s against 0.2 s for 12,600 books and 2,900 people, at start-up.
      db.exec(`
        CREATE TABLE credits_v13 (
          library_id TEXT NOT NULL REFERENCES library (id) ON DELETE CASCADE,
          person_id TEXT NOT NULL REFERENCES people (id),
          role TEXT NOT NULL,
          position INTEGER NOT NULL,
          PRIMARY KEY (library_id, person_id, role)
        ) WITHOUT ROWID;
        INSERT INTO credits_v13 (library_id, person_id, role, position)
          SELECT library_id, person_id, role, position FROM credits
          WHERE +library_id IN (SELECT id FROM library) AND +person_id IN (SELECT id FROM people);
        DROP TABLE credits;
        ALTER TABLE credits_v13 RENAME TO credits;
      `);
    },
  },
];

/**
 * Migration 12: every user keeps seeing the books that are in no folder watched by a user nor in the organized
 * folder; those that are in one stop being visible to all. Only the recorded paths of the folders are known here, not where each machine has
 * them: the books stored relative to a folder are recognized by its id, the others by their path.
 */
function hideFolderBooks(db: DatabaseSync): void {
  const folders = db.prepare('SELECT id, path FROM library_folders').all() as { id: string; path: string }[];
  const covering = new Set(
    (
      db
        .prepare('SELECT DISTINCT w.folder_id FROM user_library_folders w JOIN users u ON u.id = w.user_id')
        .all() as { folder_id: string }[]
    ).map((row) => row.folder_id),
  );
  const shared = db.prepare("SELECT value FROM settings WHERE key = 'libraryOrganizationFolder'").get() as
    | { value: string }
    | undefined;
  const sharedId = /^"root:([^"/]+)"$/.exec(shared?.value ?? '')?.[1];
  if (sharedId !== undefined) covering.add(sharedId);

  const containers = folders.filter((folder) => covering.has(folder.id)).map((folder) => `${comparableFolderPath(folder.path)}/`);
  const recorded = new Map(folders.map((folder) => [folder.id, folder.path]));
  const covered = (stored: string): boolean => {
    let location = stored;
    const root = /^root:([^/]+)\/(.*)$/.exec(stored);
    if (root) {
      if (covering.has(root[1])) return true;
      const folder = recorded.get(root[1]);
      if (folder === undefined) return false;
      location = `${comparableFolderPath(folder)}/${root[2]}`;
    }
    const file = comparableFolderPath(location);
    return containers.some((container) => file.startsWith(container));
  };

  const mark = db.prepare('UPDATE library SET visible_to_all = 0 WHERE id = ?');
  for (const book of db.prepare('SELECT id, path FROM library').all() as { id: string; path: string }[]) {
    if (covered(book.path)) mark.run(book.id);
  }
}

/**
 * A recorded folder path in the form two of them are compared in, whatever machine wrote them: either
 * separator, no trailing one; a Windows path (drive letter or share) ignoring case. Used by migration 12 and
 * by the visibility rule, which must agree: a change here changes what the migration did not.
 */
export function comparableFolderPath(value: string): string {
  const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^([a-z]:|\/\/)/i.test(slashed) ? slashed.toLowerCase() : slashed;
}

/** Migration 11. */
function shareOrganizedFolder(db: DatabaseSync): void {
  const parse = (value: string | undefined): unknown => {
    try {
      return value === undefined ? undefined : JSON.parse(value);
    } catch {
      return undefined;
    }
  };
  const mode = parse(
    (db.prepare("SELECT value FROM settings WHERE key = 'libraryOrganization'").get() as { value: string } | undefined)?.value,
  );
  // With the organization on, a user's organized folder was walked whether or not they still watched it.
  const walked = mode === 'ask' || mode === 'always';
  // In the order `UserRepository.activeId()` picks the user the app reopens on.
  const chosen = db
    .prepare(
      `SELECT u.id, s.value FROM users u
       JOIN user_settings s ON s.user_id = u.id AND s.key = 'libraryOrganizationFolder'
       ORDER BY u.last_active_at DESC, u.created_at`,
    )
    .all() as { id: string; value: string }[];
  const folderId = (folder: string): string => {
    const known = db.prepare('SELECT id FROM library_folders WHERE path = ? ORDER BY added_at LIMIT 1').get(folder) as
      | { id: string }
      | undefined;
    if (known) return known.id;
    const id = randomUUID();
    db.prepare('INSERT INTO library_folders (id, path, added_at) VALUES (?, ?, ?)').run(id, folder, new Date().toISOString());
    return id;
  };

  // A row left from the time the folder was shared before (up to version 8) is stale.
  db.exec("DELETE FROM settings WHERE key = 'libraryOrganizationFolder'");
  let shared = false;
  for (const row of chosen) {
    const folder = parse(row.value);
    if (typeof folder !== 'string' || folder === '') continue;
    const id = folderId(folder);
    if (!shared) {
      db.prepare("INSERT INTO settings (key, value) VALUES ('libraryOrganizationFolder', ?)").run(JSON.stringify(`root:${id}`));
      shared = true;
    } else if (walked) {
      db.prepare('INSERT OR IGNORE INTO user_library_folders (user_id, folder_id) VALUES (?, ?)').run(row.id, id);
    }
  }
  db.exec("DELETE FROM user_settings WHERE key = 'libraryOrganizationFolder'");
}

/** The name of the OS session, which makes the first user's nickname; a generic one when it can't be read. */
function osNickname(): string {
  try {
    const name = userInfo().username.trim();
    if (name !== '') return name.slice(0, 40);
  } catch {
    // No such information (a restricted environment): the generic nickname below.
  }
  return 'Utilisateur';
}

/** How long a statement waits for another connection's lock before failing with "database is locked", in milliseconds. */
export const BUSY_TIMEOUT_MS = 5000;

/** Size of SQLite's page cache, in KiB (a negative `cache_size`): 64 MiB, used only as far as the database is large. */
export const PAGE_CACHE_KIB = 64 * 1024;

/**
 * Makes `db` keep the pages it read (the default, 2 MB, is smaller than a large library, which each full read
 * would then fetch again from a network share; SQLite drops the cache when another connection changed the file) and
 * wait for a lock held by another connection (a second instance of the app, a sync tool
 * reading the file) instead of failing at once, which is what SQLite does by default.
 */
export function configureConnection(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec(`PRAGMA cache_size = -${PAGE_CACHE_KIB}`);
}

/**
 * Brings `db` up to the current schema by applying, in order, the migrations newer than its
 * `PRAGMA user_version`. Each runs in its own transaction together with the version bump, so a
 * failure leaves the database at the last fully applied version. Never destructive on its own,
 * and a no-op on an up-to-date database, so it runs on every start.
 *
 * A database whose version is ahead of this build (written by a newer release) is left untouched.
 *
 * Returns whether this call freed enough of an existing database for it to be worth compacting, which the
 * caller does, since `VACUUM` can't run inside a migration's transaction: true once, when the `credits` table
 * of a database that had one is rebuilt.
 */
export function migrate(db: DatabaseSync): boolean {
  const row = db.prepare('PRAGMA user_version').get() as {
    user_version: number;
  };
  const compactionDue =
    row.user_version < CREDITS_REBUILD_VERSION &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'credits'").get() !== undefined;
  for (const migration of MIGRATIONS) {
    if (migration.version <= row.user_version) continue;
    withTransaction(db, () => {
      migration.run(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    });
  }
  return compactionDue;
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as {
    name: string;
  }[];
  if (!columns.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
