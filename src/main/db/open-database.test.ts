import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDebugSink } from '../logging/debug-log';
import type { ReconnectingDatabase } from './connection';
import { resolveDatabaseLocation } from './db-location';
import { openDatabaseAt } from './open-database';

describe('compaction after a migration', () => {
  let root: string;
  const opened: ReconnectingDatabase[] = [];
  const logged: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'skeudenn-open-'));
    setDebugSink((level, _source, message) => logged.push(`${level} ${message}`));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setDebugSink(null);
    logged.length = 0;
    for (const db of opened.splice(0)) db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const open = (create = true) => {
    const db = openDatabaseAt(root, resolveDatabaseLocation(root), { create, restore: false });
    opened.push(db);
    return db;
  };

  /** A database left at version 12, with enough credits for their rebuild to free pages. */
  function installed(): string {
    const { filePath } = resolveDatabaseLocation(root);
    open().close();
    const db = new DatabaseSync(filePath);
    db.exec(`
      INSERT INTO library (id, path, title, page_count, added_at, last_opened_at) VALUES ('a', '/a.cbz', 'A', 1, '1', '1');
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
      INSERT INTO people (id, last_name) SELECT printf('person-%036d', i), printf('name-%d', i) FROM n;
      INSERT INTO credits SELECT 'a', id, 'writer', rowid FROM people;
      CREATE INDEX idx_credits_person_id ON credits (person_id);
      PRAGMA user_version = 12;
    `);
    db.close();
    return filePath;
  }

  const vacuums = (exec: { mock: { calls: unknown[][] } }) => exec.mock.calls.filter(([sql]) => sql === 'VACUUM').length;
  const count = (db: ReconnectingDatabase) => db.prepare('SELECT COUNT(*) AS count FROM credits').get();

  /** Makes `VACUUM` fail with SQLite's primary result code `errcode`, everything else running as usual. */
  function failVacuum(errcode: number): void {
    const exec = DatabaseSync.prototype.exec;
    vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql === 'VACUUM') throw Object.assign(new Error('vacuum refused'), { errcode });
      exec.call(this, sql);
    });
  }

  it('compacts an upgraded database once, not on the later starts', () => {
    const filePath = installed();
    const before = statSync(filePath).size;
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');

    const first = open();

    expect(vacuums(exec)).toBe(1);
    expect(first.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 });
    expect(statSync(filePath).size).toBeLessThan(before);
    first.close();

    expect(count(open())).toEqual({ count: 2000 });
    expect(vacuums(exec)).toBe(1);
  });

  it('compacts when a retry opens the database without creating it', () => {
    installed();
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');

    open(false);

    expect(vacuums(exec)).toBe(1);
  });

  it('never compacts a new database', () => {
    const exec = vi.spyOn(DatabaseSync.prototype, 'exec');

    open();

    expect(vacuums(exec)).toBe(0);
  });

  // 13: SQLITE_FULL, 5: SQLITE_BUSY, 10 and 14: SQLITE_IOERR and SQLITE_CANTOPEN, which replace the connection.
  it.each([13, 5, 10, 14])('opens the database when the compaction fails with code %i', (errcode) => {
    installed();
    failVacuum(errcode);
    const close = vi.spyOn(DatabaseSync.prototype, 'close');

    const db = open();

    // Only an I/O error costs the connection.
    expect(close).toHaveBeenCalledTimes(errcode === 10 || errcode === 14 ? 1 : 0);

    expect(count(db)).toEqual({ count: 2000 });
    db.prepare("INSERT INTO settings (key, value) VALUES ('theme', '\"dark\"')").run();
    expect(logged).toEqual([expect.stringMatching(/^warn database compaction failed: Error: vacuum refused/)]);
  });
});
