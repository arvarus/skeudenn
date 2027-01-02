/**
 * The way out when the database can't be opened at start-up (ADR 0044): retry, choose another folder or quit.
 * Free of Electron: the dialogs are given by the caller.
 * @module
 */
import { readdirSync } from 'node:fs';
import path from 'node:path';

import type { DatabaseLocation } from '../../shared/data';
import { t } from '../../shared/i18n';
import { cancelRestore } from './backup-service';
import type { ReconnectingDatabase } from './connection';
import { checkDirectoryUsable, databaseLocationIn, resolveDatabaseLocation, writeLocationPointer } from './db-location';
import { databaseExists, DatabaseOpenError, openDatabaseAt, type OpenDatabaseOptions } from './open-database';

/** What the user asks for when the database can't be opened. */
export type RecoveryChoice = 'retry' | 'choose' | 'quit';

/** The dialogs {@link openDatabaseWithRecovery} asks the user through. */
export interface RecoveryDialogs {
  /**
   * Says that `failure.location`, the configured one, can't be opened; `rejected` is why the folder just chosen
   * couldn't be used either.
   */
  ask(failure: DatabaseOpenError, rejected: DatabaseOpenError | null): Promise<RecoveryChoice>;
  /** Picks a folder, or null when cancelled. `start` is where to open, absent when it can't be reached. */
  pickFolder(start: string | undefined): Promise<string | null>;
  /** Whether to create a new, empty library at `location`; `others` are the database files its folder does hold. */
  confirmCreate(location: DatabaseLocation, others: string[]): Promise<boolean>;
}

/** What {@link openDatabaseWithRecovery} depends on. */
export interface RecoveryOptions {
  userDataDir: string;
  dialogs: RecoveryDialogs;
  /** Runs each synchronous attempt (the start-up steps of `main.ts`). */
  run?: <T>(attempt: () => T) => Promise<T> | T;
}

/** The names of the database files in `directory` other than `fileName`; empty when it can't be listed. */
export function otherDatabaseFiles(directory: string, fileName: string): string[] {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && path.extname(entry.name).toLowerCase() === '.db')
      .map((entry) => entry.name)
      .filter((name) => name.toLowerCase() !== fileName.toLowerCase())
      .sort();
  } catch {
    return [];
  }
}

/** The translated text of a failure, naming the database file and why it couldn't be opened. */
export function describeOpenFailure({ location, reason, cause, message }: DatabaseOpenError): string {
  const why = t(`errors:databaseRecovery.${reason}`);
  return `${location.filePath}\n${why}${cause === undefined ? '' : `\n${message}`}`;
}

/**
 * Opens the configured database; when it can't be reached, asks the user until one opens or they quit (null).
 *
 * - Only the first attempt may create the database: a retry opens an existing one only.
 * - A chosen folder keeps the configured file name. Without a database there, one is created only once
 *   confirmed. The location pointer is rewritten only after the database opened: nothing is moved or deleted.
 * - A pending restoration is applied to the configured database only, and dropped when another one is chosen.
 *
 * An error that isn't about reaching the database is thrown.
 */
export async function openDatabaseWithRecovery({
  userDataDir,
  dialogs,
  run = (attempt) => attempt(),
}: RecoveryOptions): Promise<ReconnectingDatabase | null> {
  const configured = resolveDatabaseLocation(userDataDir);
  const open = (location: DatabaseLocation, options: OpenDatabaseOptions) =>
    run(() => openDatabaseAt(userDataDir, location, options));
  const openFailure = (error: unknown): DatabaseOpenError => {
    if (error instanceof DatabaseOpenError) return error;
    throw error;
  };

  let failure: DatabaseOpenError;
  try {
    return await open(configured, { create: true, restore: true });
  } catch (error) {
    failure = openFailure(error);
  }

  let rejected: DatabaseOpenError | null = null;
  for (;;) {
    const choice = await dialogs.ask(failure, rejected);
    rejected = null;
    if (choice === 'quit') return null;
    if (choice === 'retry') {
      try {
        return await open(configured, { create: false, restore: true });
      } catch (error) {
        failure = openFailure(error);
      }
      continue;
    }

    // Opening a dialog on an unreachable folder can hang it.
    const directory = await dialogs.pickFolder(failure.reason === 'folder' ? undefined : configured.directory);
    if (directory === null) continue;
    const chosen = databaseLocationIn(userDataDir, directory);
    try {
      const problem = checkDirectoryUsable(directory);
      if (problem !== null) throw new DatabaseOpenError(chosen, 'folder', { cause: problem });
      const found = databaseExists(chosen);
      if (!found && !(await dialogs.confirmCreate(chosen, otherDatabaseFiles(directory, chosen.fileName)))) continue;
      const same = path.relative(configured.filePath, chosen.filePath) === '';
      const db = await open(chosen, { create: !found, restore: same });
      if (!same) cancelRestore(userDataDir);
      writeLocationPointer(userDataDir, chosen.isDefault ? null : directory);
      return db;
    } catch (error) {
      rejected = openFailure(error);
    }
  }
}
