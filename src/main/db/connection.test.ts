import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DatabaseUnavailableError,
  ReconnectingDatabase,
  existingDatabaseUri,
  openExistingDatabase,
  type ConnectionEvent,
} from './connection';
import { migrate } from './schema';
import { SettingsRepository } from './settings-repository';
import { withTransaction } from './transaction';

/** What `node:sqlite` throws when the file's drive is gone (`SQLITE_IOERR_READ`). */
const ioError = () => Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 266 });

let directory: string;
let file: string;
let raw: DatabaseSync;
let db: ReconnectingDatabase;
let events: ConnectionEvent[];
let clock: number;
/** Every connection opened since the first one, so that they are all closed before the folder is removed. */
let reopened: DatabaseSync[];
let attempts: number;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'skeudenn-connection-'));
  // Characters that mean something in a URI.
  file = path.join(directory, 'library #1 %41 é.db');
  raw = new DatabaseSync(file);
  migrate(raw);
  raw.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT UNIQUE)');
  reopened = [];
  attempts = 0;
  clock = 0;
  const version = (raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  db = new ReconnectingDatabase(raw, {
    now: () => clock,
    reopen: () => {
      attempts += 1;
      const next = openExistingDatabase(file, version);
      reopened.push(next);
      return next;
    },
  });
  events = [];
  const seen = events;
  db.onChange((event) => seen.push(event));
});

afterEach(() => {
  db.close();
  for (const connection of reopened) if (connection.isOpen) connection.close();
  rmSync(directory, { recursive: true, force: true });
});

const current = () => reopened.at(-1) ?? raw;
const rows = () => db.prepare('SELECT value FROM t ORDER BY id').all().map((row) => (row as { value: string }).value);
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Makes the next `COMMIT`, `BEGIN` or other SQL of the present connection fail; the statements are not concerned. */
function failExec(sql: string): void {
  const connection = current();
  const exec = connection.exec.bind(connection);
  connection.exec = (text: string) => {
    if (text === sql || text.startsWith(sql)) throw ioError();
    exec(text);
  };
}

/** Makes every statement of the present connection fail on `run`, `get` and `all`. */
function failStatements(before?: () => void): void {
  const connection = current();
  const prepare = connection.prepare.bind(connection);
  connection.prepare = (sql: string) => {
    const statement = prepare(sql);
    const fail = () => {
      before?.();
      throw ioError();
    };
    return Object.assign(statement, { run: fail, get: fail, all: fail });
  };
}

describe('ReconnectingDatabase', () => {
  it('reconnects after an I/O error without running the failed statement again', () => {
    const insert = db.prepare('INSERT INTO t (value) VALUES (?)');
    insert.run('before');
    let runs = 0;
    failStatements(() => {
      runs += 1;
    });
    const failing = db.prepare('INSERT INTO t (value) VALUES (?)');

    expect(() => failing.run('lost')).toThrow(DatabaseUnavailableError);
    // Compiled again on the new connection, like the statement kept from before.
    insert.run('after');

    expect(runs).toBe(1);
    expect(attempts).toBe(1);
    expect(raw.isOpen).toBe(false);
    expect(rows()).toEqual(['before', 'after']);
  });

  it('keeps the repositories working across a reconnection', async () => {
    const settings = new SettingsRepository(db);
    settings.set('lastScanFolder', 'before');
    failStatements();

    expect(() => settings.getAll()).toThrow(DatabaseUnavailableError);

    expect(settings.getAll().lastScanFolder).toBe('before');
    await tick();
    expect(events).toEqual(['reconnected']);
  });

  it('lets other SQL errors through, on the same connection', () => {
    db.prepare('INSERT INTO t (value) VALUES (?)').run('a');

    expect(() => db.prepare('INSERT INTO t (value) VALUES (?)').run('a')).toThrow(/UNIQUE/);

    expect(attempts).toBe(0);
    expect(db.isAvailable()).toBe(true);
  });

  it('creates nothing when the file is gone, and reconnects once it is back', async () => {
    db.prepare('INSERT INTO t (value) VALUES (?)').run('kept');
    const content = readFileSync(file);
    failStatements(() => {
      raw.close();
      rmSync(file);
    });

    expect(() => rows()).toThrow(DatabaseUnavailableError);
    expect(db.isAvailable()).toBe(false);
    // Nothing is tried on the file by the next statements.
    expect(() => db.prepare('INSERT INTO t (value) VALUES (?)')).toThrow(DatabaseUnavailableError);
    expect(db.isReachable()).toBe(false);
    clock = 10_000;
    await db.probe();
    expect(existsSync(file)).toBe(false);
    expect(db.location()).toBe(file);

    writeFileSync(file, content);
    clock = 20_000;
    await db.probe();

    expect(db.isAvailable()).toBe(true);
    expect(rows()).toEqual(['kept']);
    await tick();
    expect(events).toEqual(['unavailable', 'reconnected']);
  });

  it('refuses an empty file left where the database was, and does not write to it', async () => {
    failStatements(() => {
      raw.close();
      writeFileSync(file, '');
    });

    expect(() => rows()).toThrow(DatabaseUnavailableError);
    clock = 10_000;
    await db.probe();

    expect(db.isAvailable()).toBe(false);
    expect(statSync(file).size).toBe(0);
  });

  it('spaces the reconnections', () => {
    failStatements();
    expect(() => rows()).toThrow(DatabaseUnavailableError);
    expect(attempts).toBe(1);

    clock = 1_000;
    failStatements();
    expect(() => rows()).toThrow(DatabaseUnavailableError);

    expect(attempts).toBe(1);
    expect(db.isAvailable()).toBe(false);
  });

  it('never reconnects inside a transaction, which leaves nothing behind', () => {
    const insert = db.prepare('INSERT INTO t (value) VALUES (?)');

    expect(() =>
      withTransaction(db, () => {
        insert.run('first');
        failExec('SELECT 1');
        try {
          db.exec('SELECT 1');
        } catch {
          // A caller that goes on after the failure must not write outside the transaction.
          expect(attempts).toBe(0);
          expect(db.isTransaction).toBe(true);
          expect(() => insert.run('second')).toThrow(DatabaseUnavailableError);
          expect(() => withTransaction(db, () => insert.run('third'))).toThrow(DatabaseUnavailableError);
          throw new Error('original');
        }
      }),
    ).toThrow('original');

    expect(db.isTransaction).toBe(false);
    expect(attempts).toBe(1);
    expect(rows()).toEqual([]);
  });

  it('does not apply a transaction whose commit failed', () => {
    failExec('COMMIT');

    expect(() => withTransaction(db, () => db.prepare('INSERT INTO t (value) VALUES (?)').run('a'))).toThrow(
      DatabaseUnavailableError,
    );

    expect(attempts).toBe(1);
    expect(rows()).toEqual([]);
  });

  it('reports the first error when SQLite already ended the transaction', () => {
    expect(() =>
      withTransaction(db, () => {
        raw.exec('ROLLBACK');
        throw new Error('original');
      }),
    ).toThrow('original');
    expect(db.isTransaction).toBe(false);
  });

  it('keeps the connection when a copy cannot be written', () => {
    failExec('VACUUM INTO');

    expect(() => db.exec("VACUUM INTO 'x.db'")).toThrow('disk I/O error');

    expect(db.isAvailable()).toBe(true);
    expect(attempts).toBe(0);
  });

  it('stays closed once closed', async () => {
    db.close();
    expect(() => rows()).toThrow(DatabaseUnavailableError);
    await db.probe();
    expect(attempts).toBe(0);
  });
});

describe('existingDatabaseUri', () => {
  it('opens an existing file for writing and never creates one', () => {
    const missing = path.join(directory, 'missing.db');

    expect(() => new DatabaseSync(existingDatabaseUri(missing))).toThrow(/unable to open/);
    expect(existsSync(missing)).toBe(false);
    const opened = new DatabaseSync(existingDatabaseUri(file));
    opened.exec("INSERT INTO t (value) VALUES ('written')");
    opened.close();
    expect(rows()).toEqual(['written']);
  });

  it.runIf(process.platform === 'win32')('keeps a UNC path out of the authority', () => {
    expect(existingDatabaseUri('\\\\server\\share\\a b.db')).toBe('file:////server/share/a%20b.db?mode=rw');
  });
});
