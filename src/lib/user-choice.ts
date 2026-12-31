/**
 * Whether the startup choice of user (see `UserChooser`) was already made in this window, so it is
 * asked once per launch. Kept outside the component: it must survive the layout remounting.
 * @module
 */
let chosen = false;
const listeners = new Set<() => void>();

/** Whether the startup choice of user was already made (or skipped) since this window started. */
export function userChoiceDone(): boolean {
  return chosen;
}

/** Records that the startup choice of user is done: it is asked once per launch. */
export function markUserChoiceDone(): void {
  chosen = true;
  for (const listener of listeners) listener();
}

/** Calls `listener` when the choice is made; returns the unsubscribe function. */
export function onUserChoiceDone(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
