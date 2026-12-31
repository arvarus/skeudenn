/**
 * Sends the renderer's own failures to the main process, which records them when the debug mode is on.
 * @module
 */
import { MAX_RENDERER_ERROR_LENGTH, type RendererErrorKind } from '@/shared/debug';

/** An error (or whatever was thrown or rejected) as a description cut to the length the main process accepts. */
export function describeRendererError(reason: unknown): string {
  let text: string;
  try {
    if (reason instanceof Error) text = reason.stack?.includes(reason.message) ? reason.stack : `${reason.name}: ${reason.message}\n${reason.stack ?? ''}`;
    else text = typeof reason === 'string' ? reason : `non-error ${typeof reason}`;
  } catch {
    text = 'unreadable error';
  }
  return text.slice(0, MAX_RENDERER_ERROR_LENGTH);
}

/** Reports one failure; never throws, and a refused call is ignored (it must not report itself). */
export function reportRendererError(kind: RendererErrorKind, reason: unknown): void {
  try {
    void window.skeudenn.debug.reportError(kind, describeRendererError(reason)).catch(() => undefined);
  } catch {
    // No bridge: nothing to report to.
  }
}
