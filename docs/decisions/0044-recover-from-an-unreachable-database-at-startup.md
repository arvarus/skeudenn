# 0044. A database that can't be opened at start-up offers a way out

- **Status:** Accepted
- **Date:** 2027-01-02

## Context

The database may sit on a network share or a removable drive ([ADR 0003](./0003-database-location-pointer-file.md)). When it isn't there at start-up, opening it fails and the app showed an error and quit. The location can only be changed from the settings, which need the database: the user was stuck until the drive came back, or had to edit `db-location.json` by hand. [ADR 0042](./0042-reconnect-the-database-after-an-io-error.md) only covers a database that drops while the app runs.

`new DatabaseSync(path)` creates a missing file, so a careless retry would show an empty library in place of the user's.

## Decision

- **A failure to reach or open the database asks the user** (`openDatabaseWithRecovery()`, `src/main/db/database-recovery.ts`): retry, choose another folder, or quit, in native dialogs in the system's language. Other start-up failures end the app as before.
- **Only the first attempt of a launch may create the database.** A retry requires a non-empty file and opens it with `mode=rw`. A new library is otherwise created only in a folder the user chose and confirmed.
- **Choosing picks a folder**, as the settings do, and keeps the configured file name.
- **The location pointer is rewritten only after the database opened**, so a folder that fails leaves the configuration as it was.
- **A pending restoration belongs to one database**: the request records it, and it is dropped for another one.

## Consequences

- A drive that isn't there no longer blocks the app.
- The first attempt still creates a missing database in a folder that can be reached, as before: this is how a first launch, and a folder newly picked in the settings, work. A share mounted as an empty folder would get an empty database at a plain launch.
- If the very first launch fails, a retry won't create the database: choosing the same folder, and confirming, does.
- A database with another name in the chosen folder can't be opened from this dialog; the file name is changed in the settings.
- The time an unreachable share takes to fail is not shortened.

## Alternatives considered

- **Fall back to the default location without asking**: an empty library would look like a lost one.
- **Pick a database file instead of a folder**: a second way of choosing the location, unlike the settings, and one that couldn't create a library.
- **Rewrite the pointer as soon as the folder is picked**: a folder that fails would become the configured one.
