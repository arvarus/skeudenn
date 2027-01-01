# 0043. One organized folder for every user, stored as a library folder

- **Status:** Accepted
- **Date:** 2027-01-02

## Context

[ADR 0022](./0022-per-user-library-folders-and-settings-groups.md) made the organized folder personal, while the rest of the organization (mode, tree, file name) is shared. The organized folder is to become the part of the library every user sees, so all users must refer to the same one. The setting held an absolute path of one machine, and a shared value is common to every machine using the database, which [ADR 0020](./0020-library-paths-relative-to-folders.md) avoids for library folders.

## Decision

- `libraryOrganizationFolder` is a shared setting. This replaces the part of ADR 0022 that made it personal.
- It is stored as `root:<library folder id>`. `LibraryFolderRepository` encodes and decodes it for `SettingsRepository`, so everything above only sees a path on this computer.
- Where that folder is on each computer lives in `library-roots.json`, like any library folder. While it isn't located, the setting reads as the path it had when added, and every user finds it under "Dossiers à localiser".
- Migration 11 takes the folder of the user active last who has one. The other users' former folders stay watched folders of theirs; no file or book is changed.

## Consequences

- Locating the folder on a computer is enough for all its users. Choosing a folder again instead records another one, for everyone on every computer.
- Migration 11 only knows the recorded paths of the folders, not where each computer has them. When the chosen path is a folder located elsewhere than where it was added, it is recorded a second time and has to be located on the other computers.
- Every user's resynchronization walks the folder while the organization is on (`LibraryOrganizer.watchedFolders()`).

## Alternatives considered

- **Keep the path in the shared setting**: each computer choosing its own path would change it for the others.
- **A path per computer in `library-roots.json` or another local file, outside `library_folders`**: a second mechanism for locating a folder, and nothing in the database to say which folder is shared.
- **Convert the path at start-up instead of in a migration**: it would match relocated folders, but leaves two stored forms to read.
