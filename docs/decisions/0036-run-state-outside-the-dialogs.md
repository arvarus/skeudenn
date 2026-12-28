# 0036. The state of a run lives outside its dialog, so it can go to the background

- **Status:** Accepted
- **Date:** 2026-12-28

## Context

The actions of Paramètres › Organisation (resynchronize, organize, convert, clean, find duplicates, empty the trash folder) run in the shared `RunDialog`, with their state in the dialog's own component: `useRun()` held "running", "stopping" and the progress, and each dialog its stage (the count, the plan of a cleanup, the groups of duplicates, the report) in `useState`. A run can last minutes on a large library, and the dialog could not be closed meanwhile (Escape, the backdrop and the cross are ignored), because closing it would have lost both the state and the way to follow and stop the run, which goes on in the main process under the `LibraryRunLock`.

The request is to send a run to the background, keep it visible and stoppable in the sidebar's panel (`LibrarySyncStatus`), reopen its dialog from there, and keep how it ended until the user looks at it. That needs the state to outlive the dialog, to be reachable from the sidebar, and, for the actions that chain steps around a decision of the user (check then rewrite the Deflate64 CBZ, analyze then clean the books, search then remove duplicates), to carry the data the next step needs (the count, the plan token, the groups) across the closing and reopening of the dialog, and across a visit to another page.

## Decision

- **A renderer-wide store** (`RunStore`, `src/lib/run-store.ts`, instance `appRuns`), pure and unit-tested like the `DataStore` ([ADR 0013](./0013-renderer-data-store-data-changed.md)) and read through `useSyncExternalStore` hooks. It holds one session: the action, an opaque `view` (what the dialog shows between steps), the step running (label, progress, "stopping") and the outcome of the last step. One at a time, which the run lock already guarantees.
- **The store runs the step, not the dialog**: the dialog gives `RunStore.start()` the task, its label and a `settle()` function that turns the answer into its next view and a one-line outcome. The store awaits the task, takes the progress of `library:scan-progress` that is its own, handles the stop (`cancelRun()`, `cancelResync()` or the action's own `cancel`) and calls `settle()` whether or not the dialog is still mounted. Dialogs keep nothing after `await`.
- **Background means no dialog mounted**: dialogs register while mounted. A step that ends with none keeps its outcome (`done`, `stopped`, `failed`, or `review` between the steps of a chained action), shown by the sidebar; the "Exécuter en arrière-plan" button of `RunDialog` is just the dialog's `onClose` while a step runs, so leaving the page does the same.
- **Reopening goes through the store and the page**: the sidebar's `RunPanel` asks the store to `reopen()` (which consumes the outcome) and navigates to Paramètres › Organisation, whose page opens the dialog of that action; the dialog reads its view and its step from the store. The dialog therefore does not have to have been mounted all along.
- **No change to the main process**: the lock, the IPC channels and the preload are untouched. `useRun()` stays as the component-state version for `ConvertPdfDialog`, which is out of scope.

## Consequences

- A new action of the page gets the background mode by writing its dialog on `useRunSession()`: a typed view with a constant initial value, and `settle()` functions instead of code after `await`. Anything needing a mounted component after a step (the organization offer after a resynchronization, a confirmation) must be kept in the view and done by an effect when the dialog shows it, as `ResyncDialog` does.
- The sidebar can show and stop any run of the page, not only a resynchronization; a step ended in the background stays in the panel until it is dismissed, reopened, or another run starts. Nothing is kept across a reload of the window or a restart (the run itself goes on in the main process, and a resynchronization is still found through `library:resync-status`).
- A session abandoned while idle (the dialog closed on its report) is dropped, after a microtask, so React's development double effects don't lose it. Tests of dialogs share the module-level store: `renderWithSkeudenn()` resets it.
- Strings that the outcome carries are translated when the step ends, in the language of that moment.

## Alternatives considered

- **A global dialog host in the root layout**: it would open the dialog on any page without navigating, but the dialogs need the Organisation page's data (the library for duplicates, the settings guard) and the request is to go to Paramètres › Organisation.
- **Keeping the state in the dialog and only hiding it** (never unmounting): a hidden Radix dialog stays in the page's tree, so leaving the page would still lose the run, and a reopen after a visit to another page would not work.
- **Lifting only the progress into a store and leaving the stages in the dialogs**: the reports and the data of the next step (plan token, groups found) would be lost when the dialog closes, which the chained actions cannot afford.
- **Notifying the end with a toast**: not wanted, nothing may open or appear by itself; the panel keeps the outcome until the user looks at it.
