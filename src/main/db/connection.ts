/**
 * The connection the repositories hold (ADR 0042): it outlives the SQLite handle under it, which is
 * replaced after an I/O error (a database on a network share that dropped) once the file is reachable
 * again. It never creates a database, never runs a statement twice and never reconnects inside a
 * transaction. Free of Electron, so the tests drive it with throw-away files.
 * @module
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { t } from '../../shared/i18n';
import { describeError, logDebug } from '../logging/debug-log';
import { configureConnection } from './schema';

/** The part of a prepared statement the app uses. */
export type Statement = Pick<StatementSync, 'get' | 'all' | 'run'>;

/** What the repositories need from a database: a `DatabaseSync` (tests) or a {@link ReconnectingDatabase} (the app). */
export interface Database {
  /** Compiles a statement. */
  prepare(sql: string): Statement;
  /** Runs SQL that returns nothing. */
  exec(sql: string): void;
  /** Whether a transaction is open. */
  readonly isTransaction: boolean;
  /** The database file, or null for an in-memory database. */
  location(): string | null;
}

/** The database could not be read or written; its message is translated, for the user. */
export class DatabaseUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super(t('errors:database.unavailable'), options);
    this.name = 'DatabaseUnavailableError';
  }
}

/** SQLite's primary result codes that say the file itself can't be used: `SQLITE_IOERR` and `SQLITE_CANTOPEN`. */
const FILE_ERROR_CODES: ReadonlySet<number> = new Set([10, 14]);

/** Whether an error of `node:sqlite` means the connection can't be trusted any more. */
export function isFileError(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  // The low byte is the primary code of an extended one (`SQLITE_IOERR_READ`…).
  return typeof code === 'number' && FILE_ERROR_CODES.has(code & 0xff);
}

/** A SQLite URI for `filePath` that opens it for reading and writing but never creates it (`mode=rw`). */
export function existingDatabaseUri(filePath: string): string {
  const segments = path.resolve(filePath).split(path.sep).join('/');
  const encoded = segments.split('/').map((segment) => encodeURIComponent(segment).replaceAll('%3A', ':'));
  const joined = encoded.join('/');
  // A UNC path starts with `//`, which has to follow an empty authority: SQLite refuses a host name there.
  return `${joined.startsWith('/') ? 'file://' : 'file:///'}${joined}?mode=rw`;
}

const userVersion = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;

/**
 * Opens a database that must already exist, and never creates one. A file whose schema is older than
 * `minVersion` is not the database the app had open (an empty file left in its place): it is refused.
 */
export function openExistingDatabase(filePath: string, minVersion: number): DatabaseSync {
  const db = new DatabaseSync(existingDatabaseUri(filePath));
  try {
    configureConnection(db);
    // Also reads the file's header, so that a file that can't be read is refused here.
    const version = userVersion(db);
    if (version < minVersion) throw new Error(`Not the database that was open (schema version ${version})`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** `unavailable`: the database can't be used; `reconnected`: a new connection replaced the broken one. */
export type ConnectionEvent = 'unavailable' | 'reconnected';

/** What {@link ReconnectingDatabase} can be given, by the tests. */
export interface ReconnectingDatabaseOptions {
  /** Opens the replacement connection; must never create the database. */
  reopen?: () => DatabaseSync;
  /** Milliseconds, for spacing the attempts. */
  now?: () => number;
  /** Least time between two reconnections, and half the spacing of the probes. */
  retryDelayMs?: number;
}

/**
 * A {@link Database} over a `DatabaseSync` that is replaced when it fails with an I/O error:
 *
 * - the failed statement is not run again: the call rejects with {@link DatabaseUnavailableError};
 * - the connection is reopened at once when possible, else by {@link probe}, which runs on a timer while
 *   the database is unavailable. Meanwhile every statement fails at once, without touching the file;
 * - inside a transaction nothing is reopened, and every statement fails until the `ROLLBACK`.
 */
export class ReconnectingDatabase implements Database {
  private broken = false;
  private closed = false;
  /** Whether {@link ConnectionEvent} `unavailable` was sent for the outage going on. */
  private announced = false;
  /** Tracked here: SQLite ends a transaction on its own after some errors, while its caller is still in it. */
  private inTransaction = false;
  /** Changes with each new connection: statements compiled on an older one are compiled again. */
  private generation = 0;
  private lastAttempt = Number.NEGATIVE_INFINITY;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly listeners: ((event: ConnectionEvent) => void)[] = [];
  private readonly file: string | null;
  private readonly reopen: () => DatabaseSync;
  private readonly now: () => number;
  private readonly retryDelayMs: number;

  /** Wraps `db`, already open and migrated. An in-memory database needs `options.reopen`. */
  constructor(
    private db: DatabaseSync,
    { reopen, now = () => performance.now(), retryDelayMs = 5_000 }: ReconnectingDatabaseOptions = {},
  ) {
    this.file = db.location();
    const version = userVersion(db);
    this.reopen = reopen ?? (() => openExistingDatabase(this.file ?? ':memory:', version));
    this.now = now;
    this.retryDelayMs = retryDelayMs;
  }

  /** Calls `listener` on each {@link ConnectionEvent}, after the call that caused it has returned. */
  onChange(listener: (event: ConnectionEvent) => void): void {
    this.listeners.push(listener);
  }

  /** Whether statements are being run. */
  isAvailable(): boolean {
    return !this.broken;
  }

  /** Reads from the file: false when it can't be, in which case the reconnection is under way. */
  isReachable(): boolean {
    try {
      this.prepare('PRAGMA user_version').get();
      return true;
    } catch {
      return false;
    }
  }

  /** Reconnects when the database is unavailable and its file is back. Never rejects. */
  async probe(): Promise<void> {
    if (!this.broken || this.closed || this.file === null) return;
    // Asked off the main thread first: looking for a file on a dead share can take seconds.
    const found = await stat(this.file).then(
      () => true,
      () => false,
    );
    if (found && this.broken && !this.closed && !this.inTransaction) this.reconnect();
  }

  /** Where the database is, known even while it can't be reached. */
  location(): string | null {
    return this.file;
  }

  /** Whether a transaction is open, as far as its caller is concerned. */
  get isTransaction(): boolean {
    return this.inTransaction;
  }

  /** Compiles a statement; it is compiled again on a new connection, never run again. */
  prepare(sql: string): Statement {
    let compiled: StatementSync | undefined;
    let generation = -1;
    const current = () => {
      if (!compiled || generation !== this.generation) {
        compiled = this.db.prepare(sql);
        generation = this.generation;
      }
      return compiled;
    };
    this.attempt(current);
    const call =
      (method: 'get' | 'all' | 'run') =>
      (...params: unknown[]) =>
        this.attempt(() => {
          const statement = current() as unknown as Record<typeof method, (...values: unknown[]) => unknown>;
          return statement[method](...params);
        });
    return { get: call('get'), all: call('all'), run: call('run') } as unknown as Statement;
  }

  /** Runs SQL that returns nothing. Transactions are `BEGIN`, `COMMIT` and `ROLLBACK`, one call each. */
  exec(sql: string): void {
    if (sql === 'ROLLBACK') {
      this.rollback();
      return;
    }
    // A copy can fail because of where it is written to, which says nothing about this connection.
    if (sql.startsWith('VACUUM INTO')) {
      this.assertUsable();
      this.db.exec(sql);
      return;
    }
    this.attempt(() => this.db.exec(sql));
    if (sql === 'BEGIN') this.inTransaction = true;
    if (sql === 'COMMIT') this.inTransaction = false;
  }

  /** Closes the connection for good. */
  close(): void {
    this.closed = true;
    this.stopProbing();
    this.discard();
  }

  private rollback(): void {
    this.inTransaction = false;
    try {
      // SQLite may have ended the transaction already.
      if (!this.closed && this.db.isOpen && this.db.isTransaction) this.db.exec('ROLLBACK');
    } catch (error) {
      // Closing the connection rolls back too, and the error that led here must be the one reported.
      if (!isFileError(error) && !this.broken) throw error;
      this.broken = true;
    }
    if (this.broken) this.reconnect();
  }

  private assertUsable(): void {
    if (this.closed || this.broken) throw new DatabaseUnavailableError();
  }

  private attempt<T>(run: () => T): T {
    this.assertUsable();
    try {
      return run();
    } catch (error) {
      if (!isFileError(error)) throw error;
      this.broken = true;
      logDebug('warn', 'main', `database I/O error: ${describeError(error)}`);
      if (!this.inTransaction) this.reconnect();
      throw new DatabaseUnavailableError({ cause: error });
    }
  }

  /** Replaces the broken connection, unless one was tried too recently; announces the outage when it can't. */
  private reconnect(): void {
    if (this.closed) return;
    if (this.now() - this.lastAttempt >= this.retryDelayMs) {
      this.lastAttempt = this.now();
      // The old one first, so that its locks don't stand in the way of the new one.
      this.discard();
      try {
        this.db = this.reopen();
        this.generation += 1;
        this.broken = false;
        this.announced = false;
        this.stopProbing();
        logDebug('info', 'main', 'database reconnected');
        this.emit('reconnected');
        return;
      } catch (error) {
        logDebug('warn', 'main', `database still unavailable: ${describeError(error)}`);
      }
    }
    if (this.announced) return;
    this.announced = true;
    this.timer = setInterval(() => void this.probe(), this.retryDelayMs + 1_000);
    this.timer.unref();
    this.emit('unavailable');
  }

  private discard(): void {
    try {
      if (this.db.isOpen) this.db.close();
    } catch (error) {
      logDebug('warn', 'main', `could not close the database: ${describeError(error)}`);
    }
  }

  private stopProbing(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private emit(event: ConnectionEvent): void {
    // Not from inside the statement that failed: a listener reads the database.
    setImmediate(() => {
      for (const listener of this.listeners) listener(event);
    });
  }
}
