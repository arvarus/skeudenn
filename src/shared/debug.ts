/**
 * The debug mode (log files for bug reports), shared between the main process and the renderer (via preload).
 * @module
 */

/** Where the debug mode stands. */
export interface DebugModeState {
  /** The saved choice (the checkbox), for the whole installation; off by default. */
  enabled: boolean;
  /** Whether the logs are on for this session only, because the app was started with `--debug`. */
  forced: boolean;
}

/** The answer to saving the debug mode. */
export type SetDebugModeResult = { status: 'ok'; state: DebugModeState } | { status: 'error'; message: string };

/** The answer to opening the logs folder: `empty` when no log was ever written. */
export type OpenLogsResult = { status: 'ok' } | { status: 'empty' } | { status: 'error'; message: string };

/** What kind of renderer failure is reported: an uncaught error, an unhandled rejection, or an error React caught. */
export const RENDERER_ERROR_KINDS = ['error', 'rejection', 'react'] as const;

/** One of the {@link RENDERER_ERROR_KINDS}. */
export type RendererErrorKind = (typeof RENDERER_ERROR_KINDS)[number];

/** Longest description of a renderer error accepted by the main process, in characters. */
export const MAX_RENDERER_ERROR_LENGTH = 4_000;
