# 0034. Keeping the PDF when converting it to CBZ: the CBZ becomes a second book

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

[ADR 0033](./0033-convert-scanned-pdf-to-cbz.md) converts a scanned PDF by swapping the book's file: the entry keeps its id and now points at the CBZ, and the PDF is parked in `.deletedBySkeudenn`. Some users want to keep the PDF as it is (the original, a file other tools read, a copy to give away) and still read the CBZ, which the library already knows how to show as two formats of one book ("Several formats of one book" in [the architecture](../architecture.md)).

Keeping the PDF means two entries, and a choice about what the second one starts with: every user keeps their own progress, rating and tags per book (`user_books`, [ADR 0019](./0019-multiple-users.md)), and a reading list holds a book at most once.

## Decision

- **An option of the conversion window**, "Keep the PDF in my library", off by default and remembered as the personal `AppSettings.keepPdfWhenConverting` (not in `SHARED_SETTINGS`: what a user does with their files is theirs). `library:convert-pdf` takes it as a second argument, a boolean, the renderer still naming the book only by its id. Unticked, [ADR 0033](./0033-convert-scanned-pdf-to-cbz.md) applies unchanged.
- **The PDF and its entry are not touched**: same path, details, progress, rating, lists; not moved to `.deletedBySkeudenn` (which isn't even looked at, so a trash folder that can't be used doesn't matter); its thumbnail is left alone.
- **The CBZ is a new entry** (own id), written beside the PDF as before (same temporary file, check and `name (2).cbz` naming), by `LibraryRepository.addFormatOf()` in **one transaction**: it copies the PDF entry's title and its lock, series, volume, release date, language and credits (the same people, in the same order), takes the page count of the conversion and the CBZ's entry count and size, and leaves the page size unmeasured (the measure is started afterwards: the CBZ's pages are the PDF's images, not its rendering). The new entry's path goes through the `PathCodec` like any other (stored relative to its library folder).
- **Every user's personal data is copied**, not only the active user's: one `INSERT … SELECT` over the PDF's `user_books` rows copies each user's current page (kept inside the page count), rating, tags, completion date and last opening. A user who had finished the PDF has finished the CBZ, and nobody finds the book unrated or on page 0 because someone else converted it. Both formats then evolve on their own, as two entries always do. The copy being part of the same transaction, a failure on any row (a user's row refused, "database is locked") leaves no entry, no credit and no partial personal data.
- **Reading lists are not copied**: a book would appear twice in them. The PDF stays in its lists; the CBZ is in none, and the user can swap them by hand.
- **Why not one entry with two files**: nothing in the schema holds two paths for a book (`library.path` is unique and every part of the app, from the reader to the organizer, works on an entry's single file), and the library page already links entries that are the same book in different formats. A second entry is the one change that costs no schema and no migration; the price is that the two copies of the details can diverge afterwards, and then (an edited series or title) stop being linked (`editionKey()`).
- **Cover and `.nfo`**: the PDF's cover sidecar and `.nfo` are copied to the CBZ's names (`copyFile` with `COPYFILE_EXCL`, regular files only, best effort), and the CBZ's thumbnail is made from them or, failing that, from its first page. When the CBZ has the PDF's name (the usual case: only the extension differs) the two share the same sidecar files and nothing is copied; they are separate files only for `name (2).cbz`. A sidecar shared by two entries is moved or trashed with whichever entry goes first (the organizer, "also trash the file"): the other book then has its cover made again from its first page, and its `.nfo` written again by the next resynchronization.
- **Order of the steps** (a failure before the database write is undone, nothing after it is): the CBZ is written and checked, then the entry is created, then (best effort) the sidecars and the thumbnail, then `data:changed` with the new entry (`{ scope: 'library', upserted: [entry] }`, as the active user sees it) and the page measure is kicked. A stop, a failure or a database that refuses removes the CBZ and its temporary file and leaves the PDF's entry as it was; nothing is announced.
- **The edit window stays open** when the PDF is kept: the book it edits is untouched, so its unsaved edits are not lost, and its conversion button is disabled for the rest of that window's life ("The CBZ was added to your library…"), since a second click would only add a second CBZ. (After a swap the window closes, as before: its entry is stale.) The details are copied when the CBZ is made; saving the edit window afterwards changes the PDF's entry only.
- **The default layout of the organized folder files the new entry in a folder of its own**: with an empty `libraryStructure` a comic's place is `<folder>/<name> (<library id>)/<file>`, and the CBZ, in the PDF's folder, has another id, so "Organiser toute la bibliothèque…" counts it as not in place and would move it to `<name> (<its id>)/`. With a tree of levels both files are in the same folder and in place. Nothing in the organizer was changed for that (a test records it): it is harmless (the file and its sidecars move, the entry follows), but the CBZ counts among the books to organize.

## Consequences

- A kept PDF doubles the disk space of the book (the CBZ is about as large as the PDF), and the library shows one book with "Formats : CBZ, PDF".
- Converting the same PDF twice with the box ticked gives two CBZ (`name.cbz`, `name (2).cbz`), which the duplicates search then offers as a group of the same format.
- Details, rating and the like are copied once: editing one entry doesn't edit the other.
- A new setting and a changed IPC signature (`library:convert-pdf` now takes a boolean), documented where those are.

## Alternatives considered

- **Copying only the active user's data**: simpler, but other users would find the CBZ unrated, unread and without tags while the PDF holds their data.
- **Copying the reading lists too**: the book would be in each list twice, and "next unread book" would offer both.
- **One entry with an alternate file path**: needs a schema change and every consumer of `library.path` to understand it; far larger than the feature.
- **Making the new entry the first one and the PDF the copy**: the PDF's entry must stay exactly as it is (its id is in lists, sessions and the user's habits).
- **Writing the CBZ where the default layout would put it** (a folder named with the new id): the CBZ would no longer be beside the PDF the user knows, and the id has to exist before the file does; the organizer's move does the same job when asked.
