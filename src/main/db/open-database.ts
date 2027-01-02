/**
 * Opening the database at a given location, at start-up. Free of Electron, so the tests run on
 * temporary directories.
 * @module
 */
import { mkdirSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import type { DatabaseLocation } from '../../shared/data';
import { errorText } from '../../shared/errors';
import { describeError, logDebug } from '../logging/debug-log';
import { applyPendingRestore } from './backup-service';
import { isFileError, openExistingDatabase, ReconnectingDatabase } from './connection';
import { configureConnection, migrate } from './schema';

/**
 * Why a database couldn't be opened: its `folder` can't be reached or created, no database file is there
 * (`missing`, when none may be created), or the file can't be opened, read or written (`open`).
 */
export type OpenFailureReason = 'folder' | 'missing' | 'open';

/** The database of a location couldn't be opened or reached, which the user can do something about. */
export class DatabaseOpenError extends Error {
  constructor(
    readonly location: DatabaseLocation,
    readonly reason: OpenFailureReason,
    options?: ErrorOptions,
  ) {
    super(options?.cause === undefined ? `Database not found: ${location.filePath}` : errorText(options.cause), options);
    this.name = 'DatabaseOpenError';
  }
}

/**
 * SQLite's primary result codes that are about the file and not about the statements run on it: `PERM`, `BUSY`,
 * `LOCKED`, `READONLY`, `IOERR`, `CORRUPT`, `FULL`, `CANTOPEN`, `AUTH` and `NOTADB`.
 */
const ACCESS_ERROR_CODES: ReadonlySet<number> = new Set([3, 5, 6, 8, 10, 11, 13, 14, 23, 26]);

/** Whether `error` comes from the file system or from SQLite's access to the file, as opposed to a bug. */
export function isDatabaseAccessError(error: unknown): boolean {
  const { errcode, syscall } = (error ?? {}) as { errcode?: unknown; syscall?: unknown };
  if (typeof syscall === 'string') return true;
  // The low byte is the primary code of an extended one.
  return typeof errcode === 'number' && ACCESS_ERROR_CODES.has(errcode & 0xff);
}

/**
 * Whether a database is at `location`: an empty file holds none. Throws {@link DatabaseOpenError} when that
 * can't be told, so that an unreachable location is never taken for an empty one.
 */
export function databaseExists(location: DatabaseLocation): boolean {
  try {
    return statSync(location.filePath).size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new DatabaseOpenError(location, 'folder', { cause: error });
  }
}

/**
 * Gives back to the file the pages a migration freed, and returns the connection to go on with. A failure (a
 * network share, a lock held elsewhere, a full disk) costs only the space: it is logged and not tried again.
 * After an I/O error the connection is replaced, as {@link ReconnectingDatabase} does (ADR 0042).
 */
function compact(db: DatabaseSync, filePath: string): DatabaseSync {
  const started = performance.now();
  try {
    db.exec('VACUUM');
    logDebug('info', 'main', `database compacted in ${Math.round(performance.now() - started)} ms`);
    return db;
  } catch (error) {
    logDebug('warn', 'main', `database compaction failed: ${describeError(error)}`);
    if (!isFileError(error)) return db;
    db.close();
    return openExistingDatabase(filePath, 0);
  }
}

/** How {@link openDatabaseAt} opens a location. */
export interface OpenDatabaseOptions {
  /** Whether the folder and the database may be created when they aren't there. */
  create: boolean;
  /** Whether a pending restoration is applied first (only to the database it was asked for). */
  restore: boolean;
}

/**
 * Opens the database of `location`, migrates its schema and, once after a migration that frees much of it,
 * compacts it (ADR 0047). The connection returned reconnects to that same file
 * after an I/O error, without ever creating it again. Without `create`, nothing is created: a missing file is a
 * {@link DatabaseOpenError}, and a pending restoration is left waiting. An error that isn't about reaching the
 * database is thrown as it is.
 */
export function openDatabaseAt(
  userDataDir: string,
  location: DatabaseLocation,
  { create, restore }: OpenDatabaseOptions,
): ReconnectingDatabase {
  const { directory, filePath } = location;
  if (create) {
    try {
      mkdirSync(directory, { recursive: true });
    } catch (error) {
      throw new DatabaseOpenError(location, 'folder', { cause: error });
    }
  } else if (!databaseExists(location)) {
    throw new DatabaseOpenError(location, 'missing');
  }
  let db: DatabaseSync | undefined;
  try {
    // A restoration asked for before the last quit replaces the file now, while nothing has it open.
    if (restore) applyPendingRestore(userDataDir, directory, filePath);
    if (create) {
      db = new DatabaseSync(filePath);
      configureConnection(db);
    } else {
      // `mode=rw`: a file that has gone since it was looked for isn't created again.
      db = openExistingDatabase(filePath, 0);
    }
    if (migrate(db)) db = compact(db, filePath);
    return new ReconnectingDatabase(db);
  } catch (error) {
    if (db?.isOpen) db.close();
    if (!isDatabaseAccessError(error)) throw error;
    throw new DatabaseOpenError(location, 'open', { cause: error });
  }
}
