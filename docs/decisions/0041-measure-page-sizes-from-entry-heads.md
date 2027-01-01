# 0041. Page sizes measured from the start of each entry, the limit on `measure` counting inactivity

- **Status:** Accepted
- **Date:** 2027-01-01

## Context

The [page size measure](../architecture.md#page-sizes-background-measure) inflated every page of a CBZ to read a few bytes of its header: the whole archive went through the network for a book on a share. At about 4 MB/s, a book of a few hundred megabytes takes longer than the 60 s that [ADR 0018](./0018-decoder-timeouts-and-archive-ownership.md) gave `measure`, so the decoder process was killed (closing the reader's open books with it) and the same book was tried again at every launch.

## Decision

- **Only the beginning of each CBZ page is read.** `CbzArchive.pageSize()` reads the entry through a file handle of its own (`examineEntryHead()`), 16 KiB of compressed data first, then four times as much in all at each step, until `readImageSizeFromPrefix()` can answer as the whole file would. The local header is parsed there; what is read and what is inflated are both bounded by `MAX_ENTRY_SIZE`.
- **The limit on `measure` is an inactivity limit.** The decoder sends a progress message once the file is open and after each page; each one starts the 60 s again. `open`, `inspect` and `listJunk` keep a limit on the whole call.

## Consequences

- Measuring a 585 MB, 181-page CBZ on such a share took 5.5 s, against about a minute for the whole pages.
- A real hang is still killed, 60 s after the last page. A file that loops while still reporting pages is bounded by its number of pages.
- A damaged page body behind a readable header is now counted (it used to be left out, as the CRC is no longer checked). The averages of sound books are unchanged.
- The ZIP local header is parsed in two places, node-stream-zip and `zip-entry-head.ts`.
- A CBR is still read whole when opened, and a very large one on a slow share can still exceed the limit before its first page.

## Alternatives considered

- **Destroying node-stream-zip's entry stream early**: only the last stage of its pipe is destroyed, and the reader under it may have an `fs.read` in flight; if the archive is closed meanwhile, its error is emitted with no listener and the decoder process dies.
- **A longer fixed limit**: no value suits both a hang and a slow share, and the whole archive would still be downloaded.
