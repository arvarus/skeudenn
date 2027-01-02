# 0045. Each user sees the shared books and their own

- **Status:** Accepted
- **Date:** 2027-01-02

## Context

Every book was visible to every user ([ADR 0019](./0019-multiple-users.md)), although library folders are watched per user ([ADR 0022](./0022-per-user-library-folders-and-settings-groups.md)) and a folder one user watches may be neither reachable nor relevant to another. Since [ADR 0043](./0043-shared-organized-folder-stored-as-a-library-folder.md) the organized folder is common to every user, so it can be the part of the library everyone sees.

## Decision

- A user sees the books of the organized folder (whether the organization is on or not), those of the folders they watch, those they added on their own (`user_books.added`) and those marked `library.visible_to_all`.
- A book belongs to a folder by its stored path (`root:<id>/…`, [ADR 0020](./0020-library-paths-relative-to-folders.md)); a library folder at the same place as a watched one, or inside it, counts too, "place" being where the folders are on this computer or where they were when added.
- The rule is written once, as an SQL condition (`FolderBookVisibility`, `src/main/db/book-visibility.ts`), that `LibraryRepository`, `ReadingListRepository` and `StatsRepository` apply. Nothing about visibility is stored per folder: watching or forgetting a folder changes it at once.
- Hiding never deletes. A hidden book acts like one that isn't in the library: it can't be read by id, edited, removed, converted or added to a list, and its places in the lists are preserved.
- `added` is set by an explicit addition ("add a file", a folder added without watching it) and by opening or importing a book the folders don't show. Opening or importing a book a folder already shows doesn't set it, so forgetting the folder still hides it.
- `visible_to_all` defaults to 1. Migration 12 sets it to 0 on the books then in a watched folder (of any user) or in the organized one, and this release writes 0 on every book it adds. A book nobody watches any more is therefore not mistaken for a public one, while a book added by an older release to a shared database stays visible to everyone.
- A run over several books (resynchronization, conversions, cleaning, removal, organization) takes its view of the library when it starts (`LibraryRepository.pinned()`).
- What is about files and not about a user reads the whole library: the existence checks of scans and adds (`hasPath`, `idOfPath`), `adoptRoots`, moving the entries of a renamed folder, the page measure, thumbnail pruning and rebuilding, and clearing the library.

## Consequences

- A new query of the `library` table for something a user sees must apply the condition; one used to detect duplicates or to keep caches must not.
- A book opened by a user who doesn't see it, with "add opened books" off, is read anonymously.
- Removing a book from the library still removes it for everyone who sees it.
- With the organization set to `always`, books added from a personal folder are moved into the organized folder and become shared.
- Choosing another organized folder hides the former folder's books from the users who don't watch it.
- Migration 12 only knows the recorded paths of the folders: a book stored by absolute path under a folder located elsewhere on a computer than where it was added stays visible to everyone.
- This is not access control: there are no passwords, and the database holds everything.
- What a forgotten folder would hide can be counted by evaluating the condition without that folder.

## Alternatives considered

- **A table of who sees which book, filled by scans and watches**: every watch, forget, move and merge would have to keep it in step.
- **Treating a book in no watched folder as public**: a forgotten folder's books would appear to everyone.
- **Filtering in the renderer**: each view would apply the rule, and the main process's actions would not.
