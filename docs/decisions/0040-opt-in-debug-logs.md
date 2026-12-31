# 0040. Opt-in debug logs, in files that stay on the computer

- **Status:** Accepted
- **Date:** 2026-12-31

## Context

The app wrote no log file: what it printed only reached a terminal, and the errors of the decoder process, the PDF processes and the page were lost. To investigate a user's problem we need files they can attach to a bug report. Those can hold private data (comic names and paths, API keys inside URLs), and the problem may be one that stops the app from starting, before the database, hence the settings, can be read.

## Decision

A debug mode, off by default, writes log files to `<userData>/logs`.

- **The choice is not a setting of the database**: it is `{"enabled": true}` in `<userData>/debug-mode.json`, read before anything else, so the start-up is logged. Anything else in that file means off. It applies to the whole installation. It is changed in the "À propos" page, next to the link to report a problem, and takes effect at once.
- **`--debug`** turns the logs on for one session without changing the file. A second launch is refused by the single-instance lock and writes nothing itself; its `--debug` turns the logs on in the running instance until that one quits.
- **Only the main process writes.** The decoder and PDF processes already report to it (answers, exits, kills), so what is logged is what it sees of them; their standard output is not captured. The page sends its errors over `debug:report-error`, validated, length-capped and limited to 20 a minute.
- **One choke point for privacy and safety** (`src/main/logging/log-format.ts`): every line has the home folder replaced by `~` (either separator, JSON-escaped, percent-encoded, any case on Windows and macOS), keys, tokens, URL credentials and `data:` URLs redacted, line breaks and control characters neutralized, and a length cap. Other paths and file names are kept. Callers never pass IPC arguments, settings, nicknames or database content; messages from the users and reading lists channels, which can quote a name, are reduced to the kind of failure.
- **Bounded and harmless**: 3 files of 2 MB, appended synchronously; a failed write is dropped and nothing is tried for 30 seconds; something else than a regular file under a log's name is removed, not written through.
- **Off means nothing**: no sink is installed (`logDebug()` returns at once), no file or folder is created, and the console output is what it was.
- No new dependency.

## Consequences

- A new long run over the files adds its channel to `RUN_CHANNELS` (`debug-log.ts`) so that its result is logged, and logs each file it fails on with `logFileFailure()`.
- A message that can quote private data must not reach `logDebug()`; the masking is a safety net for paths and keys, not a licence.
- Synchronous appends cost a fraction of a millisecond per line, on the local disk only.

## Alternatives considered

- A key of `AppSettings`: per user by default, and unreadable before the database opens.
- A logging library: rotation and masking are small, and masking has to be ours anyway.
- Logging always: files with the names of a person's comics, without them having asked.
- Passing `--debug` or the choice to the decoder and PDF processes so that they write their own files: several writers to rotate, for little more than the main process already sees.
