/**
 * What the main process calls to record something for a bug report. It does nothing until the debug mode gives it
 * somewhere to write (see `debug-mode.ts`), so callers never test whether it is on. Free of Electron.
 *
 * Never hand it IPC arguments, settings values, user nicknames, image bytes or database content.
 * @module
 */

/** Severity of a line. */
export type LogLevel = 'info' | 'warn' | 'error';

/** The process a line is about. */
export type LogSource = 'main' | 'decoder' | 'pdf' | 'renderer';

/** Receives the lines while the debug mode is on. */
export type DebugSink = (level: LogLevel, source: LogSource, message: string) => void;

let sink: DebugSink | null = null;

/** Sets where the lines go; null (the initial state) drops them. */
export function setDebugSink(next: DebugSink | null): void {
  sink = next;
}

/** Records one line when the debug mode is on; never throws. */
export function logDebug(level: LogLevel, source: LogSource, message: string): void {
  if (!sink) return;
  try {
    sink(level, source, message);
  } catch {
    // Logging must never break what it observes.
  }
}

/** Stack frames kept for an error. */
const MAX_STACK_FRAMES = 8;

/**
 * An error as text: its name, code, message and first stack frames. The message of a `SyntaxError` is left out,
 * since it quotes the text that didn't parse (the content of a file).
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return typeof error === 'string' ? error : `non-error ${typeof error}`;
  const code = (error as { code?: unknown }).code;
  const head = `${error.name}${typeof code === 'string' ? ` [${code}]` : ''}`;
  const message = error.name === 'SyntaxError' ? '' : `: ${error.message}`;
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at /.test(line))
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => line.trim());
  return [`${head}${message}`, ...frames].join('\n');
}

/** Records the failure of one file in a long run. */
export function logFileFailure(run: string, filePath: string, error: unknown): void {
  logDebug('warn', 'main', `${run} failed for ${filePath}: ${describeError(error)}`);
}

/** The channels whose result is recorded in full (counts): the long runs and what moves or deletes files. */
const RUN_CHANNELS: ReadonlySet<string> = new Set([
  'library:add-file',
  'library:add-folders',
  'library:resync',
  'library:organize',
  'library:organize-all',
  'library:analyze-cleanup',
  'library:apply-cleanup',
  'library:convert-cbr',
  'library:count-deflate64',
  'library:convert-deflate64',
  'library:analyze-pdf',
  'library:convert-pdf',
  'library:empty-deleted',
  'library:clean-folders',
  'library:remove',
  'library:remove-many',
  'library:remove-missing-files',
  'data:export',
  'data:import',
  'data:clear-library',
  'data:clear-cache',
  'database:create-backup',
]);

/** Their messages can quote a nickname or the name of a reading list: only the kind of failure is recorded. */
const PRIVATE_CHANNELS = /^(users|reading-lists):/;

/** The status, counts and flags of a result, never its texts (paths, names, tokens) but its error message. */
export function summarizeResult(result: unknown): string {
  if (typeof result !== 'object' || result === null) return '';
  const parts: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}=${value}`);
    else if (key === 'status' || (key === 'message' && 'status' in result && result.status === 'error')) {
      parts.push(`${key}=${String(value)}`);
    }
  }
  return parts.join(' ');
}

/** Records how a long run ended. */
export function logRunResult(name: string, result: unknown): void {
  const failed = (result as { status?: unknown } | null)?.status === 'error';
  logDebug(failed ? 'warn' : 'info', 'main', `${name}: ${summarizeResult(result)}`);
}

/** Records the answer of an IPC handler when it is worth it: a long run, or an error result. */
export function logIpcResult(channel: string, result: unknown): void {
  if (!sink || typeof result !== 'object' || result === null) return;
  const status = (result as { status?: unknown }).status;
  if (PRIVATE_CHANNELS.test(channel)) {
    if (status === 'error') logDebug('warn', 'main', `${channel}: status=error`);
    return;
  }
  if (RUN_CHANNELS.has(channel) || status === 'error') logRunResult(channel, result);
  // The sources of a metadata search that failed while others answered.
  const errors = (result as { errors?: unknown }).errors;
  if (channel.startsWith('metadata:') && Array.isArray(errors)) {
    for (const error of errors) logDebug('warn', 'main', `${channel}: ${String(error)}`);
  }
}

/** Records an IPC handler that threw or rejected: the channel and the error, never the arguments. */
export function logIpcFailure(channel: string, error: unknown): void {
  if (!sink) return;
  const what = PRIVATE_CHANNELS.test(channel)
    ? error instanceof Error
      ? error.name
      : typeof error
    : describeError(error);
  logDebug('error', 'main', `${channel} failed: ${what}`);
}
