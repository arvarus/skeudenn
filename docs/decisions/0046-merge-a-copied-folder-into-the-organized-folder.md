# 0046. Merging a copied folder into the organized folder

- **Status:** Accepted
- **Date:** 2027-01-02

## Context

A library copied from a local folder to a network share, which then became the organized folder ([ADR 0043](./0043-shared-organized-folder-stored-as-a-library-folder.md)), leaves two entries per book: the old one holds everyone's progress, ratings, tags, reading-list places and reading time, the new one is the file read from now on and, for a user who only watches the share, the only one they see ([ADR 0045](./0045-each-user-sees-the-shared-books-and-their-own.md)). The paths differ, so the merge of two entries of one file (`adoptRoots()`) doesn't apply. There can be thousands of them, in a database on a network share.

## Decision

- A user-started action of Paramètres › Organisation merges the entries of one chosen library folder (named by its id, [ADR 0009](./0009-ipc-argument-validation.md)) into those of the organized folder. It covers every entry, whoever sees it, and the folder list deliberately shows every library folder holding books, including those only other users watch: the old folder often belongs to another profile.
- Two entries are the same book when they have the same file name (case ignored) and the same recorded `file_size`, and only when each has exactly one such counterpart. No file is read: the copies are only looked for in directory listings (as the check for missing files does, [ADR 0039](./0039-missing-files-offered-not-removed-at-startup.md)), so that a stale entry never takes the data away from a file still there, and no cloud file is downloaded. An unreachable organized folder is refused.
- It runs in two steps. The confirmation applies the pairs of the analysis that a new comparison still finds.
- The entry of the organized folder is kept. The merge is the existing `mergeEntries()`, which now also keeps the older date of addition and keeps every user's page inside the kept entry's page count.
- The database is backed up first ([ADR 0024](./0024-database-backups.md)); without a copy, nothing is merged.
- Books are merged in transactions of at most 100 books or 200 ms, with the event loop given back in between, under the library run lock.
- As soon as a book is merged, the old folder and those inside it stop being watched by every user, and each user who watched one keeps seeing the books left in it, as books they added (`user_books.added`). Both happen in the transaction of the first merges. Without this, one unmatched book would keep the folder watched and a resynchronization would add the merged files again, which the "always" organization would then duplicate.
- No file is touched.
- The database is then compacted with `VACUUM` on the main thread.

## Consequences

- A merge can't be undone other than by restoring the backup, which also undoes what was done since. The copy rotates with the other backups (`backupKeep`).
- A stop or a failure leaves some books merged and the others as they were, each batch being complete.
- `VACUUM` blocks the main process while it rewrites the database, a matter of seconds for a library of this size. In a worker thread, the writes of the main process would instead wait for its lock and could fail after the busy timeout.
- A watched folder that contains the old one would add the merged books again at the next resynchronization; the report says so.
- The books left unmatched are no longer walked: new files added to the old folder are not found, and those books stay visible to their former watchers until removed.
- A write made on an old entry while the run goes on (a page read, a rating) after that entry was merged is lost.
- A list that already held both entries keeps the place of the organized one.

## Alternatives considered

- Comparing contents (hashes): it reads every file over the network, for a case where name and size suffice; ambiguous books are left alone.
- Removing the old folder's entries and adding them again: personal data would be lost.
- Repointing the old entry at the new file and dropping the new one: the same result for the user data, but the new entry's details (a `.nfo`, a lookup) would be the ones to merge back, and `mergeEntries()` already does it the other way.
- One transaction for everything: the lock on the database would be held, and the main process blocked, for the whole run.
