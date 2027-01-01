# 0042. The database connection is replaced after an I/O error

- **Status:** Accepted
- **Date:** 2027-01-01

## Context

The database may sit on a network share ([ADR 0003](./0003-database-location-pointer-file.md)), which drops when the computer sleeps. In a log of v1.1.0, every call then failed with `ERR_SQLITE_ERROR: disk I/O error`: the hourly timers raised uncaught exceptions, the page measure gave up, and only a restart brought the app back. That the open connection stays unusable once the share is back is inferred from that log, not reproduced.

`new DatabaseSync(path)` creates a missing file, so reopening it carelessly would put an empty library where a database could not be reached. A write whose outcome is unknown must not be sent again.

## Decision

- **The repositories hold a `ReconnectingDatabase`** (`src/main/db/connection.ts`), through the `Database` interface that a `DatabaseSync` satisfies too. It replaces the SQLite connection under them.
- **An I/O error (`SQLITE_IOERR`) or `SQLITE_CANTOPEN` breaks the connection.** The failed call rejects with a translated `DatabaseUnavailableError` and is **never run again**. The connection is reopened at once (a transient error goes unnoticed beyond that one failure), at most once every 5 seconds.
- **When it can't be reopened**, every call fails at once without touching the file, a timer looks for the file (an asynchronous `stat`, so a dead share doesn't block the main process) and reconnects when it is there, and the windows show a banner.
- **Reopening never creates a database**: the file is opened with the SQLite URI `mode=rw`, and a file whose `user_version` is lower than the one first opened (an empty file) is refused. It is the file opened at start-up, whatever the location pointer says since.
- **Nothing is reopened inside a transaction**: every statement fails until the `ROLLBACK`.
- **Unattended work never throws** (`createBackgroundTasks()`): what the database stopped is logged and run again after the reconnection. The page measure ends its run without giving up on the books, including those whose measure failed while the database couldn't be read.
- **After a reconnection the views reload**, so that they show what the database holds, not a value whose write failed.

## Consequences

- The app works again without a restart, up to a few seconds after the share is back.
- An action made during the outage is lost and has to be done again; the banner says nothing can be saved.
- A `COMMIT` that fails with an I/O error is reported as failed, although over a network the server may have applied it. The reload shows which; a run that had moved files for it puts them back.
- Repositories type their database as `Database`: new code must not keep a `DatabaseSync`, nor send `BEGIN`, `COMMIT` or `ROLLBACK` other than as those exact strings (`withTransaction()`).
- Only these two SQLite codes are handled. A drop reported otherwise would still need a restart.

## Alternatives considered

- **Check the file before each statement**: a synchronous call on a share for every query, and no protection between the check and the query.
- **Retry the failed statement**: risks applying a write twice.
- **A local copy or cache of the database, or WAL**: two copies to reconcile, and WAL is unsafe on a share.
- **Restart the app on the first error**: loses the reader's page and any run under way.
