# 0038. The `.nfo` records the archive's facts, so a scan needn't open it

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

Adding a folder opens every unknown comic to count its pages, then measures them again in the background. On a large folder that was already scanned (on another computer, or after the database was cleared) this is slow, and on a network share or a cloud drive it reads or downloads every file. The `.nfo` beside a comic already travels with it, but it is user-supplied text, possibly written by another tool, in any encoding.

## Decision

The `.nfo` holds one self-closing element, `<skeudenn pages files width height size/>`. A new comic whose `.nfo` has a complete, plausible set of these values, and whose size on disk equals `size`, is registered from them without being opened.

Staleness is judged by the file size only. Modification times change when a library is copied or synchronized, which is exactly when the shortcut is useful.

In an existing file the element is spliced in at byte level, before the root's closing tag, without decoding or re-encoding anything. When that isn't clearly safe the file is left alone. Facts are only written when complete, when the file on disk still has the recorded size, and when the `.nfo` belongs to a single comic. Folder additions and the page measure never create a `.nfo`: the resynchronization and the saving of a lookup still do.

## Consequences

- Rescanning a folder costs a few `stat`s and one small read per comic.
- A comic corrupted without changing size, or one added this way that was damaged all along, only shows the problem when it is opened. This is accepted.
- The recorded page count is trusted until the book is opened: only its plausibility is checked, not that the archive holds that many pages. A wrong or hostile value shows wrong figures and can mislead what derives from them. With `pages="1"`, an unread book counts as finished (`isFinished()`: page 0 is its last page): it is left out of the unread suggestions, counted as read in the statistics, series and authors, and can unlock a reading achievement, which is never taken back. Opening it restores the real count.
- A file replaced by another of exactly the same size keeps the recorded values until it is opened or measured again.
- `avg_page_width`/`avg_page_height` must now be forgotten whenever the pages change (`LibraryRepository.touch()`, `clearImageStats()`).
- Comics that share a `.nfo`, and files that can't be extended safely, keep the slow path.
- A resynchronization reads each `.nfo` in its folders, to complete it.
  - Amended: only a manual one does. The run started at launch leaves the existing `.nfo` unread and only creates the missing ones, since reading them all is slow on a network share. An existing file without up-to-date facts then waits for a manual resynchronization, or for the page measure if its book isn't measured yet.

## Alternatives considered

- Parsing and rewriting the XML: loses comments, formatting and encoding of files the user or another tool wrote.
- A separate sidecar file: one more file per comic, and one more to move, trash and clean up.
- Comparing the modification time too: defeats the shortcut after a copy or a synchronization.
