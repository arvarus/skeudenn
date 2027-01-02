import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';

import { BUSY_TIMEOUT_MS, PAGE_CACHE_KIB, configureConnection, migrate } from './schema';

function columnNames(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

describe('migrate', () => {
  it('creates the full schema on an empty database', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);

    expect(columnNames(db, 'library')).toEqual([
      'id',
      'path',
      'title',
      'page_count',
      'current_page',
      'added_at',
      'last_opened_at',
      'file_count',
      'file_size',
      'rating',
      'tags',
      'title_locked',
      'series',
      'volume',
      'release_date',
      'language',
      'avg_page_width',
      'avg_page_height',
      'finished_at',
      'visible_to_all',
    ]);
    expect(columnNames(db, 'reading_sessions')).toEqual(['id', 'library_id', 'day', 'seconds', 'user_id']);
    expect(columnNames(db, 'settings')).toEqual(['key', 'value']);
    expect(columnNames(db, 'people')).toEqual(['id', 'first_name', 'last_name', 'nationality']);
    expect(columnNames(db, 'credits')).toEqual(['library_id', 'person_id', 'role', 'position']);
    expect(columnNames(db, 'reading_lists')).toEqual(['id', 'name', 'created_at', 'position', 'user_id']);
    expect(columnNames(db, 'reading_list_items')).toEqual(['list_id', 'library_id', 'position']);
    expect(columnNames(db, 'library_folders')).toEqual(['id', 'path', 'added_at', 'watched']);
    expect(columnNames(db, 'users')).toEqual(['id', 'nickname', 'avatar', 'avatar_type', 'created_at', 'last_active_at']);
    expect(columnNames(db, 'user_books')).toEqual([
      'user_id',
      'library_id',
      'current_page',
      'rating',
      'tags',
      'finished_at',
      'last_opened_at',
      'added',
    ]);
    expect(columnNames(db, 'user_settings')).toEqual(['user_id', 'key', 'value']);
    expect(columnNames(db, 'user_achievements')).toEqual(['user_id', 'id', 'unlocked_at']);
  });

  it('backfills the later columns on a database from the initial release, keeping its rows', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE library (
        id TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        page_count INTEGER NOT NULL,
        current_page INTEGER NOT NULL DEFAULT 0,
        added_at TEXT NOT NULL,
        last_opened_at TEXT NOT NULL
      );
      INSERT INTO library VALUES ('a', '/comics/a.cbz', 'A', 20, 5, '2024-01-01', '2024-01-02');
    `);

    migrate(db);

    expect(
      db.prepare('SELECT current_page, file_count, file_size, rating, tags, title_locked, series FROM library').get(),
    ).toEqual({
      current_page: 5,
      file_count: 0,
      file_size: 0,
      rating: 0,
      tags: '[]',
      title_locked: 0,
      series: null,
    });
    expect(columnNames(db, 'settings')).toEqual(['key', 'value']);
  });

  it('is idempotent', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec("INSERT INTO settings VALUES ('theme', '\"dark\"')");

    expect(() => migrate(db)).not.toThrow();
    expect(columnNames(db, 'library')).toHaveLength(20);
    expect(db.prepare('SELECT value FROM settings').get()).toEqual({ value: '"dark"' });
  });
});

describe('migration 12 (which books each user sees)', () => {
  const visibleToAll = (db: DatabaseSync) =>
    (db.prepare('SELECT id FROM library WHERE visible_to_all = 1 ORDER BY id').all() as { id: string }[]).map((r) => r.id);

  it('keeps for everyone only the books outside the organized and watched folders', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec(`
      ALTER TABLE library DROP COLUMN visible_to_all;
      ALTER TABLE user_books DROP COLUMN added;
      INSERT INTO library_folders (id, path, added_at) VALUES
        ('watched', 'C:\\Comics', '1'), ('nested', 'c:\\comics\\manga', '2'), ('shared', '/srv/shared', '3'),
        ('forgotten', '/srv/old', '4'), ('ghost', '/srv/ghost', '5');
      INSERT INTO user_library_folders (user_id, folder_id) VALUES ('default', 'watched'), ('deleted-user', 'ghost');
      INSERT INTO settings (key, value) VALUES ('libraryOrganizationFolder', '"root:shared"');
    `);
    const insert = db.prepare(
      "INSERT INTO library (id, path, title, page_count, added_at, last_opened_at) VALUES (?, ?, ?, 1, '1', '1')",
    );
    const books: [string, string][] = [
      ['in-watched', 'root:watched/a.cbz'],
      ['in-nested', 'root:nested/a.cbz'],
      ['in-shared', 'root:shared/a.cbz'],
      ['absolute-inside', 'C:/comics/b.cbz'],
      ['in-forgotten', 'root:forgotten/a.cbz'],
      ['in-ghost', 'root:ghost/a.cbz'],
      ['loose', '/home/me/a.cbz'],
      ['sibling', 'C:\\ComicsOld\\a.cbz'],
    ];
    for (const [id, file] of books) insert.run(id, file, id);
    db.exec('PRAGMA user_version = 11');

    migrate(db);

    expect(visibleToAll(db)).toEqual(['in-forgotten', 'in-ghost', 'loose', 'sibling']);
  });

  it('keeps for everyone the books of a database from before the folders', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE library (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, title TEXT NOT NULL, page_count INTEGER NOT NULL,
        current_page INTEGER NOT NULL DEFAULT 0, added_at TEXT NOT NULL, last_opened_at TEXT NOT NULL);
      INSERT INTO library VALUES ('a', '/comics/a.cbz', 'A', 20, 5, '2024-01-01', '2024-01-02');
    `);

    migrate(db);

    expect(visibleToAll(db)).toEqual(['a']);
  });
});

describe('migration 13 (a smaller credits table)', () => {
  /** A database as the release before left it: a `credits` table with a rowid and its index by person. */
  function beforeRebuild(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec(`
      DROP TABLE credits;
      CREATE TABLE credits (
        library_id TEXT NOT NULL REFERENCES library (id) ON DELETE CASCADE,
        person_id TEXT NOT NULL REFERENCES people (id),
        role TEXT NOT NULL,
        position INTEGER NOT NULL,
        PRIMARY KEY (library_id, person_id, role)
      );
      CREATE INDEX idx_credits_person_id ON credits (person_id);
      INSERT INTO library (id, path, title, page_count, added_at, last_opened_at) VALUES
        ('a', '/a.cbz', 'A', 1, '1', '1'), ('b', '/b.cbz', 'B', 1, '1', '1');
      INSERT INTO people (id, first_name, last_name) VALUES ('p1', 'Jean', 'Van Hamme'), ('p2', 'William', 'Vance');
      INSERT INTO credits VALUES
        ('b', 'p2', 'artist', 0), ('a', 'p1', 'writer', 0), ('a', 'p2', 'artist', 1), ('a', 'p1', 'artist', 2);
      PRAGMA user_version = 12;
    `);
    return db;
  }
  const credits = (db: DatabaseSync) =>
    db.prepare('SELECT library_id, person_id, role, position FROM credits ORDER BY library_id, position').all();
  const schema = (db: DatabaseSync) =>
    db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();

  it('keeps every credit, its role and its position', () => {
    const db = beforeRebuild();
    const before = credits(db);

    migrate(db);

    expect(before).toHaveLength(4);
    expect(credits(db)).toEqual(before);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('gives an upgraded database the schema of a fresh one', () => {
    const upgraded = beforeRebuild();
    const fresh = new DatabaseSync(':memory:');

    migrate(upgraded);
    migrate(fresh);

    expect(schema(upgraded)).toEqual(schema(fresh));
    expect(schema(upgraded).find((row) => row.name === 'credits')?.sql).toContain('WITHOUT ROWID');
    // No index at all: the primary key is the table itself, and nothing looks credits up by person.
    expect(schema(upgraded).filter((row) => row.tbl_name === 'credits')).toHaveLength(1);
  });

  it('leaves behind the credits of a missing book or person, which enforced foreign keys would refuse', () => {
    const db = beforeRebuild();
    expect(db.prepare('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
    const before = credits(db);
    db.exec(`
      PRAGMA foreign_keys = OFF;
      INSERT INTO credits VALUES ('gone', 'p1', 'writer', 0), ('a', 'nobody', 'writer', 3);
      PRAGMA foreign_keys = ON;
    `);

    migrate(db);

    expect(credits(db)).toEqual(before);
  });

  // The plan rather than a duration: looking `credits` up by its key for every pair of a book and a person took
  // 16 s on a real library, and the planner chooses so without any row in the tables.
  it('copies the credits by reading them once', () => {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');
    migrate(beforeRebuild());
    const statements = exec.mock.calls.flatMap(([sql]) => sql.split(';'));
    exec.mockRestore();
    const statement = (start: string) => statements.find((sql) => sql.trim().startsWith(start)) ?? '';
    const db = beforeRebuild();
    db.exec(statement('CREATE TABLE credits_v13'));

    const plan = db.prepare(`EXPLAIN QUERY PLAN ${statement('INSERT INTO credits_v13')}`).all() as { detail: string }[];

    expect(plan.map((step) => step.detail).filter((detail) => /^(SCAN|SEARCH) credits/.test(detail))).toEqual([
      'SCAN credits',
    ]);
  });

  it('says to compact an upgraded database once, and never a fresh one', () => {
    const upgraded = beforeRebuild();

    expect(migrate(upgraded)).toBe(true);
    expect(migrate(upgraded)).toBe(false);
    expect(migrate(new DatabaseSync(':memory:'))).toBe(false);
  });
});

const INDEXES = [
  'idx_reading_lists_user_id',
  'idx_reading_sessions_day',
  'idx_reading_sessions_user_day',
  'idx_user_books_library_id',
];

describe('versioned migrations', () => {
  const userVersion = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  const indexNames = (db: DatabaseSync) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'").all() as { name: string }[]).map(
      (i) => i.name,
    ).sort();

  it('stamps a fresh database with the latest version and its indexes', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);

    expect(userVersion(db)).toBe(13);
    expect(indexNames(db)).toEqual(INDEXES);
  });

  it('upgrades an installed, unversioned database without touching its rows', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec("INSERT INTO settings VALUES ('theme', '\"dark\"')");
    db.exec('DROP INDEX idx_reading_sessions_day; PRAGMA user_version = 0');

    migrate(db);

    expect(userVersion(db)).toBe(13);
    expect(indexNames(db)).toEqual(INDEXES);
    expect(db.prepare('SELECT value FROM settings').get()).toEqual({ value: '"dark"' });
  });

  it('adds the statistics columns to a database already at version 4', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec('DROP TABLE reading_sessions; ALTER TABLE library DROP COLUMN finished_at; PRAGMA user_version = 4');

    migrate(db);

    expect(userVersion(db)).toBe(13);
    expect(columnNames(db, 'library')).toContain('finished_at');
    expect(columnNames(db, 'reading_sessions')).toEqual(['id', 'library_id', 'day', 'seconds', 'user_id']);
  });

  it('adds the achievements table to a database already at version 5', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec('DROP TABLE achievements; PRAGMA user_version = 5');

    migrate(db);

    expect(userVersion(db)).toBe(13);
    expect(columnNames(db, 'achievements')).toEqual(['id', 'unlocked_at']);
  });

  it('hands everything personal to a first user when the users arrive (version 7)', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    // Rewind to a version-6 database holding data, then migrate again.
    db.exec(`
      DROP TABLE users; DROP TABLE user_books; DROP TABLE user_settings; DROP TABLE user_achievements;
      INSERT INTO library (id, path, title, page_count, current_page, added_at, last_opened_at, rating, tags, finished_at)
        VALUES ('a', '/a.cbz', 'A', 10, 4, '2024-01-01', '2024-02-01', 3, '["Lu"]', '2024-03-01');
      INSERT INTO settings VALUES ('readingMode', '"continuous"'), ('resyncOnStartup', 'true');
      INSERT INTO achievements VALUES ('nightOwl', '2024-04-01');
      INSERT INTO reading_lists (id, name, created_at) VALUES ('l', 'List', '2024-01-01');
      INSERT INTO reading_sessions (library_id, day, seconds) VALUES ('a', '2024-03-01', 60);
      PRAGMA user_version = 6;
    `);

    migrate(db);

    const users = db.prepare('SELECT id, nickname FROM users').all() as { id: string; nickname: string }[];
    expect(users).toHaveLength(1);
    expect(users[0].id).toBe('default');
    expect(users[0].nickname).not.toBe('');
    expect(db.prepare('SELECT * FROM user_books').all()).toEqual([
      {
        user_id: 'default',
        library_id: 'a',
        current_page: 4,
        rating: 3,
        tags: '["Lu"]',
        finished_at: '2024-03-01',
        last_opened_at: '2024-02-01',
        added: 0,
      },
    ]);
    expect(db.prepare('SELECT user_id, key FROM user_settings ORDER BY key').all()).toEqual([
      { user_id: 'default', key: 'readingMode' },
      { user_id: 'default', key: 'resyncOnStartup' },
    ]);
    expect(db.prepare('SELECT user_id, id FROM user_achievements').all()).toEqual([{ user_id: 'default', id: 'nightOwl' }]);
    expect(db.prepare('SELECT user_id FROM reading_lists').get()).toEqual({ user_id: 'default' });
    expect(db.prepare('SELECT user_id FROM reading_sessions').get()).toEqual({ user_id: 'default' });
  });

  it('gives the library folders an id and keeps them (version 8)', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec(`
      DROP TABLE library_folders;
      CREATE TABLE library_folders (path TEXT PRIMARY KEY, added_at TEXT NOT NULL);
      INSERT INTO library_folders (path, added_at) VALUES ('/a', '2024-01-01'), ('/b', '2024-01-02');
      PRAGMA user_version = 7;
    `);

    migrate(db);

    const rows = db.prepare('SELECT id, path, watched FROM library_folders ORDER BY path').all() as {
      id: string;
      path: string;
      watched: number;
    }[];
    expect(rows.map((row) => [row.path, row.watched])).toEqual([
      ['/a', 1],
      ['/b', 1],
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });

  it('makes the watched library folders each existing user\'s own (version 9)', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec(`
      DROP TABLE user_library_folders;
      INSERT INTO library_folders (id, path, added_at, watched) VALUES ('f1', '/a', '2024-01-01', 1), ('f2', '/b', '2024-01-02', 0);
      PRAGMA user_version = 8;
    `);

    migrate(db);

    expect(db.prepare('SELECT user_id, folder_id FROM user_library_folders').all()).toEqual([
      { user_id: 'default', folder_id: 'f1' },
    ]);
  });

  it('makes the metadata sources and API keys each existing user\'s own (version 10)', () => {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec(`
      INSERT INTO users (id, nickname, created_at, last_active_at) VALUES ('bob', 'Bob', '2024-01-01', '');
      INSERT INTO settings (key, value) VALUES ('comicVineApiKey', '"secret"'), ('googleBooksEnabled', 'false'), ('libraryOrganization', '"always"');
      PRAGMA user_version = 9;
    `);

    migrate(db);

    const rows = db
      .prepare("SELECT user_id, key, value FROM user_settings WHERE key IN ('comicVineApiKey', 'googleBooksEnabled') ORDER BY user_id, key")
      .all();
    expect(rows).toEqual([
      { user_id: 'bob', key: 'comicVineApiKey', value: '"secret"' },
      { user_id: 'bob', key: 'googleBooksEnabled', value: 'false' },
      { user_id: 'default', key: 'comicVineApiKey', value: '"secret"' },
      { user_id: 'default', key: 'googleBooksEnabled', value: 'false' },
    ]);
    expect(db.prepare('SELECT key FROM settings').all()).toEqual([{ key: 'libraryOrganization' }]);
  });

  /** A version-10 database: users (by last activity) with their own organized folder, and one already known library folder. */
  function beforeSharedFolder(mode: string): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    migrate(db);
    db.exec(`
      UPDATE users SET last_active_at = '2024-01-01';
      INSERT INTO users (id, nickname, created_at, last_active_at) VALUES
        ('bob', 'Bob', '2024-01-01', '2024-06-01'), ('carl', 'Carl', '2024-01-01', '2024-09-01');
      INSERT INTO settings (key, value) VALUES
        ('libraryOrganization', '"${mode}"'), ('libraryOrganizationFolder', '"/stale"');
      INSERT INTO user_settings (user_id, key, value) VALUES
        ('default', 'libraryOrganizationFolder', '"/comics/alice"'),
        ('bob', 'libraryOrganizationFolder', '"/comics/bob"'),
        ('carl', 'libraryOrganizationFolder', '""'),
        ('bob', 'theme', '"dark"');
      INSERT INTO library_folders (id, path, added_at) VALUES ('alice', '/comics/alice', '2024-01-01');
      INSERT INTO library (id, path, title, page_count, added_at, last_opened_at)
        VALUES ('a', 'root:alice/a.cbz', 'A', 10, '2024-01-01', '2024-01-01');
      PRAGMA user_version = 10;
    `);
    return db;
  }

  const sharedFolder = (db: DatabaseSync) =>
    db
      .prepare(
        `SELECT f.path, f.id FROM settings s JOIN library_folders f ON s.value = '"root:' || f.id || '"'
         WHERE s.key = 'libraryOrganizationFolder'`,
      )
      .get() as { path: string; id: string } | undefined;

  it('shares the organized folder of the most recently active user who has one (version 11)', () => {
    const db = beforeSharedFolder('ask');

    migrate(db);

    // Carl was active last but has none: Bob's.
    expect(sharedFolder(db)?.path).toBe('/comics/bob');
    // Alice's stays a folder of hers, watched, under the id its books are stored with.
    expect(db.prepare('SELECT user_id, folder_id FROM user_library_folders').all()).toEqual([
      { user_id: 'default', folder_id: 'alice' },
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_folders').get()).toEqual({ n: 2 });
    expect(db.prepare('SELECT user_id, key FROM user_settings').all()).toEqual([{ user_id: 'bob', key: 'theme' }]);
    expect(db.prepare('SELECT path FROM library').get()).toEqual({ path: 'root:alice/a.cbz' });
  });

  it('records a former organized folder that was no library folder yet (version 11)', () => {
    const db = beforeSharedFolder('always');
    db.exec('DELETE FROM library_folders');

    migrate(db);

    const alice = db.prepare("SELECT id FROM library_folders WHERE path = '/comics/alice'").get() as { id: string };
    expect(db.prepare('SELECT user_id, folder_id FROM user_library_folders').all()).toEqual([
      { user_id: 'default', folder_id: alice.id },
    ]);
  });

  it('watches nothing more while the organization is off (version 11)', () => {
    const db = beforeSharedFolder('off');

    migrate(db);

    expect(sharedFolder(db)?.path).toBe('/comics/bob');
    expect(db.prepare('SELECT * FROM user_library_folders').all()).toEqual([]);
  });

  it('shares no folder, and drops a stale shared value, when nobody has one (version 11)', () => {
    const db = beforeSharedFolder('ask');
    db.exec("DELETE FROM user_settings WHERE key = 'libraryOrganizationFolder'");

    migrate(db);

    expect(db.prepare("SELECT * FROM settings WHERE key = 'libraryOrganizationFolder'").all()).toEqual([]);
  });

  it('leaves a database from a newer release alone', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 99');

    migrate(db);

    expect(userVersion(db)).toBe(99);
    expect(columnNames(db, 'library')).toEqual([]);
  });
});

describe('configureConnection', () => {
  it('makes the connection wait for a lock held elsewhere instead of failing at once', () => {
    const db = new DatabaseSync(':memory:');
    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 0 });

    configureConnection(db);

    expect(db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: BUSY_TIMEOUT_MS });
  });

  it('gives the connection a page cache large enough for a library', () => {
    const db = new DatabaseSync(':memory:');

    configureConnection(db);

    expect(db.prepare('PRAGMA cache_size').get()).toEqual({ cache_size: -PAGE_CACHE_KIB });
  });
});
