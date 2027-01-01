/**
 * The IPC handlers of the debug mode, registered before the database opens so that start-up failures of the page
 * are recorded. The renderer never names a path (ADR 0009).
 * @module
 */
import { shell } from 'electron';
import { statSync } from 'node:fs';

import {
  MAX_RENDERER_ERROR_LENGTH,
  RENDERER_ERROR_KINDS,
  type DebugModeState,
  type OpenLogsResult,
  type RendererErrorKind,
  type SetDebugModeResult,
} from '../../shared/debug';
import { errorText } from '../../shared/errors';
import { t } from '../../shared/i18n';
import { logDebug } from '../logging/debug-log';
import type { DebugMode } from '../logging/debug-mode';
import { createRateLimiter } from '../logging/rate-limit';
import { handle } from './handle';
import { IpcArgumentError, args, booleanArg, expectString } from './validate';

// Channel names are shared with preload.ts: keep them in sync.
export const DEBUG_CHANNELS = {
  getState: 'debug:get-state',
  setEnabled: 'debug:set-enabled',
  openLogsFolder: 'debug:open-logs-folder',
  reportError: 'debug:report-error',
} as const;

/** Most renderer errors recorded per minute. */
const RENDERER_ERRORS_PER_MINUTE = 20;

/** Registers the handlers around `debugMode`. */
export function registerDebugIpc(debugMode: DebugMode): void {
  const limit = createRateLimiter(RENDERER_ERRORS_PER_MINUTE, 60_000);

  handle(DEBUG_CHANNELS.getState, args(), (): DebugModeState => debugMode.state());

  handle(DEBUG_CHANNELS.setEnabled, args(booleanArg), (_event, enabled): SetDebugModeResult => {
    try {
      return { status: 'ok', state: debugMode.setEnabled(enabled) };
    } catch (error) {
      return { status: 'error', message: t('errors:debug.saveFailed', { message: errorText(error) }) };
    }
  });

  handle(DEBUG_CHANNELS.openLogsFolder, args(), async (): Promise<OpenLogsResult> => {
    // Nothing is created just to be shown.
    if (!statSync(debugMode.directory, { throwIfNoEntry: false })?.isDirectory()) return { status: 'empty' };
    const message = await shell.openPath(debugMode.directory);
    return message === '' ? { status: 'ok' } : { status: 'error', message: t('errors:debug.openFailed', { message }) };
  });

  handle(
    DEBUG_CHANNELS.reportError,
    args(
      (kind) => {
        if (!RENDERER_ERROR_KINDS.includes(kind as RendererErrorKind)) throw new IpcArgumentError('kind', 'a kind of error');
        return kind as RendererErrorKind;
      },
      (description) => expectString(description, 'description', MAX_RENDERER_ERROR_LENGTH),
    ),
    (_event, kind, description) => {
      const { allowed, dropped } = limit();
      if (!allowed) return;
      if (dropped > 0) logDebug('warn', 'renderer', `${dropped} errors not recorded (too many)`);
      logDebug('error', 'renderer', `${kind}: ${description}`);
    },
  );
}
