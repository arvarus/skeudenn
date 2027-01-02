# 0039. Missing files are offered for removal at start-up, never removed unasked

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

With `resyncOnStartup`, the resynchronization started at launch removed on its own the entries whose file was gone, with their progress, rating, tags and reading-list places of every user. Nobody asked for that run, and a file can be missing for a moment (drive not plugged in yet, share not mounted, sync tool still working). Without that setting, a missing file was only noticed when its book was opened.

## Decision

The start-up resynchronization only adds comics (`resyncLibrary()` with `removeMissing` false). Missing files are looked for by a separate check (`createMissingFilesCheck()`, on by default, personal setting `checkMissingFilesOnStartup`) whose result a window shows as a dialog. Nothing is removed without confirmation; the books declined are offered again at the next start. A manual resynchronization is unchanged.

- The books are split in two groups: **deleted** (`ENOENT` while the file's directory can be listed), ticked, and **inaccessible** (directory gone or unreadable, unplugged drive, unreachable share, permission or I/O error), not ticked. Books under a library folder not linked on this machine are left out.
- Removal only changes the database and the local thumbnail cache: no file is moved, parked in `.deletedBySkeudenn`, trashed or deleted, sidecars included, unlike `library:remove`.
- The check does **not** hold the `LibraryRunLock`, so that no action is refused at launch. It starts after the start-up resynchronization (and its organization step), and if a run took the lock while it looked, it waits for the lock to be free and looks again at what it found. The removal holds the lock and looks at every chosen book again (same path in the database, file still missing, a "deleted" one not turned inaccessible).
- The renderer names the books by their ids under the token of the check ([ADR 0009](./0009-ipc-argument-validation.md)); only books of that check can be removed through it.

## Consequences

- The check doesn't look again at the files the start-up resynchronization has just seen, when that run completed and no other run followed it; a file deleted between the two is only reported at the next start. Without such a run (`resyncOnStartup` off; run refused, stopped or failed), a library on a slow share costs one directory listing per directory in the background. Nothing is read, so no cloud placeholder is downloaded.
- A comic moved by hand between library folders is added again by the resynchronization while its old entry is offered for removal; until the user confirms, both are listed.
- A book whose own folder was deleted (the default layout of the organized folder keeps one per comic) counts as inaccessible, so it is not ticked.

## Alternatives considered

- **Removing the deleted ones and asking only about the others**: keeps the silent loss of personal data this is meant to stop.
- **Holding the lock during the check**: simpler to reason about, but refuses the user's actions for as long as a network share takes to answer.
