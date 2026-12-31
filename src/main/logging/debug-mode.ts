/**
 * Whether the debug mode is on, and the log it writes. The saved choice lives in a small file of `userData` rather
 * than in the settings, so that it can be read before the database opens. Free of Electron.
 * @module
 */
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { DebugModeState } from '../../shared/debug';
import { setDebugSink, type LogLevel, type LogSource } from './debug-log';
import { createFileLog, type FileLogOptions } from './file-log';
import { createHomeMasker, sanitizeMessage } from './log-format';

/** The command line option that turns the logs on for one session. */
export const DEBUG_FLAG = '--debug';

/** The file of `userData` holding the saved choice. */
export const DEBUG_MODE_FILE = 'debug-mode.json';

/** The logs folder, inside `userData`. */
export const LOGS_DIRECTORY = 'logs';

const MAX_CONFIG_BYTES = 1_024;

/** Whether a command line asks for the logs. */
export function hasDebugFlag(argv: readonly string[]): boolean {
  return argv.includes(DEBUG_FLAG);
}

/** The saved choice: on only for a small regular file saying `{"enabled": true}`; anything else is off. */
export function readDebugChoice(userData: string): boolean {
  try {
    const file = path.join(userData, DEBUG_MODE_FILE);
    const info = lstatSync(file);
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES) return false;
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && 'enabled' in parsed && parsed.enabled === true;
  } catch {
    return false;
  }
}

/** Saves the choice (written aside then renamed, so a planted link is replaced, not written through). */
export function writeDebugChoice(userData: string, enabled: boolean): void {
  const file = path.join(userData, DEBUG_MODE_FILE);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ enabled }), { flag: 'w' });
  renameSync(temporary, file);
}

/** What {@link createDebugMode} depends on. */
export interface DebugModeOptions {
  /** Electron's `userData` directory. */
  userData: string;
  /** Whether this session was started with {@link DEBUG_FLAG}. */
  forced: boolean;
  /** The home folders to mask, and the platform they belong to. */
  homes: readonly (string | undefined)[];
  platform: string;
  /** The lines describing the app and the system, asked each time they are written. */
  header: () => string[];
  /** A clock. */
  now?: () => Date;
  /** Limits of the files, for tests. */
  files?: Pick<FileLogOptions, 'maxBytes' | 'maxFiles'>;
}

/** The debug mode of the whole installation. */
export interface DebugMode {
  /** The logs folder. */
  directory: string;
  /** The saved choice and the session's override. */
  state(): DebugModeState;
  /** Saves the choice and applies it at once; throws when it can't be saved. */
  setEnabled(enabled: boolean): DebugModeState;
  /** Turns the logs on for the rest of the session (`--debug`), the saved choice unchanged. */
  force(): void;
}

/** Reads the saved choice and, when it or `forced` asks for it, starts logging (see `logDebug()`). */
export function createDebugMode({
  userData,
  forced,
  homes,
  platform,
  header,
  now = () => new Date(),
  files,
}: DebugModeOptions): DebugMode {
  const directory = path.join(userData, LOGS_DIRECTORY);
  const mask = createHomeMasker(homes, platform);
  const format = (level: LogLevel, source: LogSource, message: string) =>
    `${now().toISOString()} ${level.toUpperCase()} [${source}] ${sanitizeMessage(message, mask)}`;
  const headerLines = () => header().map((line) => format('info', 'main', line));
  const log = createFileLog({ directory, header: headerLines, ...files });
  let enabled = readDebugChoice(userData);
  let session = forced;
  let active = false;

  const apply = () => {
    const wanted = enabled || session;
    if (wanted === active) return;
    active = wanted;
    if (!wanted) {
      setDebugSink(null);
      return;
    }
    setDebugSink((level, source, message) => log.write(format(level, source, message)));
    log.write(format('info', 'main', `debug logging started${session ? ` (${DEBUG_FLAG})` : ''}`), ...headerLines());
  };
  apply();

  const state = (): DebugModeState => ({ enabled, forced: session });
  return {
    directory,
    state,
    setEnabled(next) {
      writeDebugChoice(userData, next);
      enabled = next;
      apply();
      return state();
    },
    force() {
      session = true;
      apply();
    },
  };
}
