/**
 * Local, file-based storage: a single SQLite database, by default in the user
 * data directory (never in the cloud, never in Chromium's storage) — see
 * db-location.ts for how the user can point it elsewhere, and open-database.ts for
 * how it is opened. Uses Node's built-in `node:sqlite` module, so no native module
 * needs to be compiled or shipped alongside Electron.
 * @module
 */
import { app } from 'electron';

import type { DatabaseLocation } from '../../shared/data';
import { resolveDatabaseLocation } from './db-location';

/** Where the database lives for this run, resolved from Electron's `userData` directory (see db-location.ts). */
export function databaseLocation(): DatabaseLocation {
  return resolveDatabaseLocation(app.getPath('userData'));
}
