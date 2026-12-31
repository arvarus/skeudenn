# 0037. Open the database after the page is painted

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

`node:sqlite` is synchronous and runs in the main process ([ADR 0002](./0002-local-storage-node-sqlite.md)). With a large library in a database on a network share, the start-up work (open, put the stored paths in order, list the books) held that process for about 19 seconds, before and around `createWindow()`. The window then stayed white for good.

The cause was reproduced with an artificial 20 second synchronous wait before `createWindow()` in a packaged app: Chromium's network service is reported as crashed and restarted as soon as the main process is free again, and the load of the page started by `loadFile()` is lost. The window stays on `about:blank`, and **no** `did-fail-load` nor `did-finish-load` is ever emitted. Loading the page again works.

## Decision

The main process creates the window first and does nothing long before the page runs. The page, once its static spinner is painted (`afterPaint()`), calls `app:start`, the first of its calls. Only then does the main process open the database, put the paths in order and register the handlers of the other channels, and it answers the call when that is done. The background tasks (thumbnail pruning, backup, trash, resynchronization, page measure) start afterwards.

The load of the page is watched (`createPageLoadGuard()`): it is retried after a `did-fail-load`, or when the page hasn't called `app:start` within 30 seconds, at most three times, after which an error box is shown and the app quits.

## Consequences

- The spinner shows while the database opens, whatever its size. The main process is still blocked meanwhile: the window can't be moved smoothly and Windows may label it "Not responding" if clicked.
- **The renderer must not call any channel before `app.start()` has resolved** (`src/renderer.tsx`), apart from those registered before the window: `app:*`. A call made earlier rejects, no handler being registered.
- Nothing can write to the library before the stored paths are put in order: no handler exists and no background task runs yet. Code added to `runStartup()` (`src/main.ts`) must keep that order.
- Each step is timed and logged (`[startup] …`, `createStepRunner()`), with a pause between two so that Chromium's messages are processed.
- A database that can't be opened now shows an error box and quits, instead of leaving a process without a window.

## Alternatives considered

- **Moving the database to a worker thread or a utility process**: removes the blocking altogether, but every repository call becomes asynchronous. Out of proportion for this problem.
- **Registering the handlers before the window, making each wait for the database**: each registration takes its repository as an argument, so all of them would have to be changed.
- **Retrying on `did-fail-load` only**: the lost load emits no such event.
