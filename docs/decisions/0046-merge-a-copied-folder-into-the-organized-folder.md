# 0046. Merging a copied folder into the organized folder

- **Status:** Accepted
- **Date:** 2027-01-02

## Context

A library copied from a local folder to a network share, which then became the organized folder ([ADR 0043](./0043-shared-organized-folder-stored-as-a-library-folder.md)), leaves two entries per book: the old one holds everyone's progress, ratings, tags, reading-list places and reading time, the new one is the file read from now on and, for a user who only watches the share, the only one they see ([ADR 0045](./0045-each-user-sees-the-shared-books-and-their-own.md)). The paths differ, so the merge of two entries of one file (`adoptRoots()`) doesn't apply. There can be thousands of them, in a database on a network share.

## Decision

- A user-started action of Paramètres › Organisation merges the entries of one chosen library folder (named by its id, [ADR 0009](./0009-ipc-argument-validation.md)) into those of the organized folder. It covers every entry, whoever sees it.
- Two entries are the same book when they have the same file name (case ignored) and the same recorded `file_size`, and only when each has exactly one such counterpart. Nothing is read from disk: the comparison is quick on a share and never downloads a cloud file.
- It runs in two steps. The confirmation applies the pairs of the analysis that a new comparison still finds.
- The entry of the organized folder is kept. The merge is the existing `mergeEntries()`, which now also keeps the older date of addition and keeps every user's page inside the kept entry's page count.
- The database is backed up first ([ADR 0024](./0024-database-backups.md)); without a copy, nothing is merged.
- Books are merged in transactions of at most 100 books or 200 ms, with the event loop given back in between, under the library run lock.
- A folder left with no entry stops being watched by every user. No file is touched.
- The database is then compacted with `VACUUM` on the main thread.

## Consequences

- A merge can't be undone other than by restoring the backup, which also undoes what was done since. The copy rotates with the other backups (`backupKeep`).
- A stop or a failure leaves some books merged and the others as they were, each batch being complete.
- `VACUUM` blocks the main process while it rewrites the database, a matter of seconds for a library of this size. In a worker thread, the writes of the main process would instead wait for its lock and could fail after the busy timeout.
- A watched folder that contains the old one would add its files again; the report says so.
- A list that already held both entries keeps the place of the organized one.

## Alternatives considered

- Comparing contents (hashes): it reads every file over the network, for a case where name and size suffice; ambiguous books are left alone.
- Removing the old folder's entries and adding them again: personal data would be lost.
- Repointing the old entry at the new file and dropping the new one: the same result for the user data, but the new entry's details (a `.nfo`, a lookup) would be the ones to merge back, and `mergeEntries()` already does it the other way.
- One transaction for everything: the lock on the database would be held, and the main process blocked, for the whole run.
