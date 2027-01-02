import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBackup, pendingRestore, scheduleRestore } from './backup-service';
import type { ReconnectingDatabase } from './connection';
import { resolveDatabaseLocation, writeLocationPointer } from './db-location';
import { openDatabaseWithRecovery, otherDatabaseFiles, type RecoveryChoice, type RecoveryDialogs } from './database-recovery';
import { DatabaseOpenError, isDatabaseAccessError, openDatabaseAt } from './open-database';

describe('database recovery', () => {
  let root: string;
  let userData: string;
  /** The folder the pointer designates: `share` is a file at first, so that it can't be reached on any platform. */
  let share: string;
  let library: string;
  const opened: ReconnectingDatabase[] = [];

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'skeudenn-recovery-'));
    userData = path.join(root, 'userData');
    mkdirSync(userData);
    share = path.join(root, 'share');
    writeFileSync(share, '');
    library = path.join(share, 'library');
    writeLocationPointer(userData, library);
  });

  afterEach(() => {
    for (const db of opened.splice(0)) db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const bringShareBack = () => {
    rmSync(share);
    mkdirSync(library, { recursive: true });
  };

  /** A database with one setting, to recognize it. */
  const makeDatabase = (directory: string, mark = 'mine') => {
    mkdirSync(directory, { recursive: true });
    const location = { ...resolveDatabaseLocation(userData), directory, filePath: path.join(directory, 'skeudenn.db') };
    const db = openDatabaseAt(userData, location, { create: true, restore: false });
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('mark', mark);
    db.close();
    return location.filePath;
  };

  const markOf = (db: ReconnectingDatabase) =>
    (db.prepare("SELECT value FROM settings WHERE key = 'mark'").get() as { value: string } | undefined)?.value;

  /** Dialogs that answer in turn; each choice may first change the disk. */
  const dialogs = (choices: (RecoveryChoice | (() => RecoveryChoice))[], folders: (string | null)[] = [], confirm = true) => {
    const ask = vi.fn<RecoveryDialogs['ask']>(async () => {
      const next = choices.shift() ?? 'quit';
      return typeof next === 'function' ? next() : next;
    });
    return {
      ask,
      pickFolder: vi.fn<RecoveryDialogs['pickFolder']>(async () => folders.shift() ?? null),
      confirmCreate: vi.fn<RecoveryDialogs['confirmCreate']>(async () => confirm),
    };
  };

  const recover = async (ui: RecoveryDialogs) => {
    const db = await openDatabaseWithRecovery({ userDataDir: userData, dialogs: ui });
    if (db) opened.push(db);
    return db;
  };

  it('creates the database on a first launch without asking anything', async () => {
    writeLocationPointer(userData, null);
    const ui = dialogs([]);
    expect(await recover(ui)).not.toBeNull();
    expect(ui.ask).not.toHaveBeenCalled();
    expect(existsSync(path.join(userData, 'skeudenn.db'))).toBe(true);
  });

  it('says the folder is unreachable, and quits without writing anything', async () => {
    const ui = dialogs(['quit']);
    expect(await recover(ui)).toBeNull();
    expect(ui.ask.mock.calls[0][0]).toMatchObject({ reason: 'folder', location: { directory: library } });
    expect(resolveDatabaseLocation(userData).directory).toBe(library);
  });

  it('opens the database on a retry once the share is back', async () => {
    const ui = dialogs([
      () => {
        bringShareBack();
        makeDatabase(library);
        return 'retry';
      },
    ]);
    const db = await recover(ui);
    expect(markOf(db as ReconnectingDatabase)).toBe('mine');
  });

  it.each(['absent', 'empty'])('never creates a database on a retry when the file is %s', async (state) => {
    const file = path.join(library, 'skeudenn.db');
    const ui = dialogs([
      () => {
        bringShareBack();
        if (state === 'empty') writeFileSync(file, '');
        return 'retry';
      },
      'quit',
    ]);
    expect(await recover(ui)).toBeNull();
    expect(ui.ask.mock.calls[1][0]).toMatchObject({ reason: 'missing' });
    expect(existsSync(file)).toBe(state === 'empty');
    if (state === 'empty') expect(statSync(file).size).toBe(0);
  });

  it('opens an existing database in the chosen folder and keeps that choice', async () => {
    const other = path.join(root, 'other');
    makeDatabase(other, 'theirs');
    const ui = dialogs(['choose'], [other]);
    const db = await recover(ui);
    expect(markOf(db as ReconnectingDatabase)).toBe('theirs');
    expect(ui.confirmCreate).not.toHaveBeenCalled();
    expect(resolveDatabaseLocation(userData).directory).toBe(other);
    // The unreachable folder isn't asked about the dialog's starting point.
    expect(ui.pickFolder).toHaveBeenCalledWith(undefined);
  });

  it('writes no pointer directory when the default folder is chosen', async () => {
    makeDatabase(userData);
    expect(await recover(dialogs(['choose'], [userData]))).not.toBeNull();
    expect(resolveDatabaseLocation(userData).isDefault).toBe(true);
  });

  it('creates a library in an empty folder only once confirmed', async () => {
    const empty = path.join(root, 'empty');
    mkdirSync(empty);
    writeFileSync(path.join(empty, 'other.db'), 'x');

    const refused = dialogs(['choose', 'quit'], [empty], false);
    expect(await recover(refused)).toBeNull();
    expect(refused.confirmCreate.mock.calls[0][1]).toEqual(['other.db']);
    expect(existsSync(path.join(empty, 'skeudenn.db'))).toBe(false);
    expect(resolveDatabaseLocation(userData).directory).toBe(library);

    expect(await recover(dialogs(['choose'], [empty]))).not.toBeNull();
    expect(existsSync(path.join(empty, 'skeudenn.db'))).toBe(true);
    expect(resolveDatabaseLocation(userData).directory).toBe(empty);
    expect(readFileSync(path.join(empty, 'other.db'), 'utf-8')).toBe('x');
  });

  it('brings the choice back when the folder dialog is cancelled', async () => {
    const ui = dialogs(['choose', 'quit'], [null]);
    expect(await recover(ui)).toBeNull();
    expect(ui.ask).toHaveBeenCalledTimes(2);
    expect(ui.ask.mock.calls[1][1]).toBeNull();
  });

  it('brings the choice back, pointer untouched, when the chosen location fails too', async () => {
    const broken = path.join(root, 'broken');
    mkdirSync(broken);
    writeFileSync(path.join(broken, 'skeudenn.db'), 'this is not a database, but it is long enough to be read as one'.repeat(20));
    const ui = dialogs(['choose', 'choose', 'quit'], [broken, path.join(share, 'nowhere')]);
    expect(await recover(ui)).toBeNull();
    expect(ui.ask.mock.calls[1][1]).toMatchObject({ reason: 'open', location: { directory: broken } });
    expect(ui.ask.mock.calls[2][1]).toMatchObject({ reason: 'folder' });
    // The message stays about the configured database.
    expect(ui.ask.mock.calls[2][0]).toMatchObject({ location: { directory: library } });
    expect(resolveDatabaseLocation(userData).directory).toBe(library);
  });

  describe('a pending restoration', () => {
    /** A database holding "now", with a backup holding "before" and a restoration of it asked for. */
    const askToRestore = (directory: string) => {
      const file = makeDatabase(directory, 'before');
      const db = openDatabaseAt(userData, { ...resolveDatabaseLocation(userData), directory, filePath: file }, { create: false, restore: false });
      const backup = createBackup(db, directory);
      db.prepare("UPDATE settings SET value = 'now' WHERE key = 'mark'").run();
      db.close();
      expect(scheduleRestore(userData, directory, backup.name, file)).toBeNull();
      return backup.name;
    };

    it('waits while the database is unreachable, and is applied to it once it is back', async () => {
      bringShareBack();
      const name = askToRestore(library);
      const parked = path.join(root, 'parked');
      renameSync(library, parked);
      writeFileSync(library, '');
      const ui = dialogs([
        () => {
          expect(pendingRestore(userData)).toBe(name);
          rmSync(library);
          renameSync(parked, library);
          return 'retry';
        },
      ]);
      const db = await recover(ui);
      expect(markOf(db as ReconnectingDatabase)).toBe('before');
      expect(pendingRestore(userData)).toBeNull();
    });

    it('is dropped when another database is chosen, which is left as it was', async () => {
      const elsewhere = path.join(root, 'elsewhere');
      bringShareBack();
      const name = askToRestore(library);
      makeDatabase(elsewhere, 'theirs');
      // The same backup name beside the other database must not be applied to it.
      mkdirSync(path.join(elsewhere, '.skeudenn'));
      writeFileSync(path.join(elsewhere, '.skeudenn', name), readFileSync(path.join(library, '.skeudenn', name)));
      rmSync(library, { recursive: true });
      writeFileSync(library, '');

      const db = await recover(dialogs(['choose'], [elsewhere]));
      expect(markOf(db as ReconnectingDatabase)).toBe('theirs');
      expect(pendingRestore(userData)).toBeNull();
    });
  });

  it('lets through an error that is not about reaching the database', async () => {
    const bug = new TypeError('a bug');
    const run = () => {
      throw bug;
    };
    await expect(openDatabaseWithRecovery({ userDataDir: userData, dialogs: dialogs([]), run })).rejects.toBe(bug);
  });

  it('tells access errors from bugs', () => {
    expect(isDatabaseAccessError({ errcode: 14 })).toBe(true);
    expect(isDatabaseAccessError({ errcode: 522 })).toBe(true);
    expect(isDatabaseAccessError({ errcode: 1 })).toBe(false);
    expect(isDatabaseAccessError({ code: 'UNKNOWN', syscall: 'mkdir' })).toBe(true);
    expect(isDatabaseAccessError(new Error('bug'))).toBe(false);
    expect(new DatabaseOpenError(resolveDatabaseLocation(userData), 'missing').message).toContain('skeudenn.db');
  });

  it('lists the other database files of a folder', () => {
    for (const name of ['skeudenn.db', 'b.db', 'a.DB', 'notes.txt']) writeFileSync(path.join(userData, name), 'x');
    expect(otherDatabaseFiles(userData, 'skeudenn.db')).toEqual(['a.DB', 'b.db']);
    expect(otherDatabaseFiles(path.join(root, 'nowhere'), 'skeudenn.db')).toEqual([]);
  });
});
