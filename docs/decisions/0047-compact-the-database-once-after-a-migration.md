# 0047. The database is compacted once after a migration that frees much of it

- **Status:** Accepted
- **Date:** 2027-01-02

## Context

On a library of 12,612 books and 42,209 credits (a 15.2 MB file), the credits took 9.6 MB: the table (3.9 MB), the index SQLite keeps for its primary key (3.8 MB) and `idx_credits_person_id` (1.9 MB), which no query uses, the authors' pages being computed in the renderer. Rebuilding `credits` as a `WITHOUT ROWID` table and dropping that index brings the file to about 9.6 MB, but SQLite keeps the freed pages in the file until a `VACUUM`, which can't run inside a transaction, hence not inside a [migration](./0010-versioned-migrations.md).

## Decision

- `migrate()` returns whether it freed enough of an existing database to be worth compacting: true only for the run that applies migration 13 to a database that already had a `credits` table.
- `openDatabaseAt()` then runs `VACUUM`, at start-up, before anything else reads the database.
- The compaction is best effort: a failure (network share, lock held by another machine, full disk) is recorded in the debug log and the app starts. It is not tried again. After an I/O error the connection is replaced, as [ADR 0042](./0042-reconnect-the-database-after-an-io-error.md) does.

## Consequences

- That one start takes longer, the more so on a network share; the spinner stays up. `VACUUM` needs free space for a temporary copy and for its rollback journal.
- A compaction that fails, or a start interrupted between the migration and the end of `VACUUM`, leaves a file that is no smaller. Later writes reuse its free pages.
- Restoring a backup made before migration 13 migrates and compacts it again.
- An older release sharing the database sees the same table, columns and keys; it leaves the newer `user_version` alone and never creates the index again.
- A later migration that frees much space must extend the condition `migrate()` returns.

## Alternatives considered

- **`VACUUM` at every start, or when `freelist_count` is high**: rewrites the whole file, over the network too, for little after the first time.
- **Remembering a failed compaction to retry it**: state to store for a gain in size only, and a database that fails every time would be rewritten at every start.
- **`PRAGMA auto_vacuum`**: needs a `VACUUM` to be turned on, and then moves pages at every commit.
