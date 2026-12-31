/**
 * The log files: appended line by line, rotated by size, never able to break the app. Free of Electron.
 * @module
 */
import { appendFileSync, lstatSync, mkdirSync, renameSync, rmSync, type Stats } from 'node:fs';
import path from 'node:path';

/** Name of the file being written; older ones are `skeudenn.1.log`, `skeudenn.2.log`… */
export const LOG_FILE_NAME = 'skeudenn.log';

/** Most bytes a log file holds before it is rotated. */
export const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;

/** How many log files are kept, the current one included. */
export const MAX_LOG_FILES = 3;

/** How long nothing is tried after a write failed (disk full, locked file), ms. */
const RETRY_AFTER_MS = 30_000;

/** Settings of {@link createFileLog}. */
export interface FileLogOptions {
  /** The logs folder, created on the first line. */
  directory: string;
  /** Lines written at the top of each file started by a rotation, already formatted. */
  header?: () => string[];
  /** Most bytes per file ({@link MAX_LOG_FILE_BYTES}). */
  maxBytes?: number;
  /** Files kept ({@link MAX_LOG_FILES}). */
  maxFiles?: number;
  /** A clock in milliseconds. */
  now?: () => number;
}

/** Appends already formatted lines. */
export interface FileLog {
  /** Appends the lines; a failure drops them, silently. */
  write(...lines: string[]): void;
}

const statOf = (file: string): Stats | null => lstatSync(file, { throwIfNoEntry: false }) ?? null;

/**
 * The log of `directory`. Writes are synchronous (local disk, a few short lines), so that what led to a crash is
 * on disk. Something else than a regular file under a log's name (a planted link) is removed, never written through.
 */
export function createFileLog({
  directory,
  header = () => [],
  maxBytes = MAX_LOG_FILE_BYTES,
  maxFiles = MAX_LOG_FILES,
  now = Date.now,
}: FileLogOptions): FileLog {
  const current = path.join(directory, LOG_FILE_NAME);
  const rotated = (index: number) => path.join(directory, LOG_FILE_NAME.replace(/\.log$/, `.${index}.log`));
  let failedAt: number | null = null;

  const rotate = () => {
    if (maxFiles > 1) {
      rmSync(rotated(maxFiles - 1), { force: true });
      for (let index = maxFiles - 2; index >= 1; index--) {
        if (statOf(rotated(index))) renameSync(rotated(index), rotated(index + 1));
      }
      renameSync(current, rotated(1));
    } else {
      rmSync(current, { force: true });
    }
  };

  return {
    write(...lines) {
      if (failedAt !== null && now() - failedAt < RETRY_AFTER_MS) return;
      try {
        mkdirSync(directory, { recursive: true });
        // A link planted in place of the folder would send the files elsewhere.
        if (!statOf(directory)?.isDirectory()) throw new Error('not a folder');
        let existing = statOf(current);
        if (existing && !existing.isFile()) {
          rmSync(current, { force: true });
          existing = null;
        }
        let data = lines.map((line) => `${line}\n`).join('');
        const size = existing?.size ?? 0;
        if (size > 0 && size + Buffer.byteLength(data) > maxBytes) {
          rotate();
          data = header().map((line) => `${line}\n`).join('') + data;
        }
        appendFileSync(current, data, { mode: 0o600 });
        failedAt = null;
      } catch {
        failedAt = now();
      }
    },
  };
}
