/**
 * The renderer's one {@link RunStore}, fed by `window.skeudenn`: the run of Paramètres › Organisation
 * that the dialogs and the sidebar share.
 * @module
 */
import { RunStore } from './run-store';

/** The run of the action being run, or just run, from Paramètres › Organisation. */
export const appRuns = new RunStore({
  // Read at each use: the fake of a test replaces it.
  get library() {
    return window.skeudenn.library;
  },
});
