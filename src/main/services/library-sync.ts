/**
 * Resynchronizes the library with the folders it was built from: new comics are added, comics whose
 * file is gone are removed (unless asked not to, see `removeMissing`).
 * @module
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_REPORTED_FAILURES,
  type ResyncStep,
  type ResyncStepName,
  type ScanFailure,
  type ScanProgress,
} from '../../shared/library';
import { DISK_CONCURRENCY, forEachConcurrent } from '../concurrency';
import type { ArchiveSummary } from '../decoder/protocol';
import type { LibraryRepository } from '../db/library-repository';
import { ROOT_PREFIX } from '../db/path-roots';
import { logDebug } from '../logging/debug-log';
import { foldPath, isInside } from '../path-containment';
import { coverSidecarPath } from './cover-sidecar';
import { createFolderWalker, scanIntoLibrary } from './library-scanner';
import { completeNfo, nfoPathFor, writeNfoIfMissing } from './nfo';

/** What `resyncLibrary` did. */
export interface ResyncSummary {
  /** Comics added to the library. */
  added: number;
  /** Library entries removed because their file no longer exists. */
  removed: number;
  /** Files that couldn't be opened. */
  failed: number;
  /** The first `MAX_REPORTED_FAILURES` of those files, with the reason. */
  failures: ScanFailure[];
  /** `.nfo` sidecars created for comics that had none (not the existing ones given the archive's facts). */
  nfoWritten: number;
  /** Cover thumbnails created for comics that had none. */
  coversExtracted: number;
  /** Folders that couldn't be read (missing, unplugged drive): left alone, nothing removed from them. */
  unreachable: number;
  /** The entries added, for the library organization. */
  addedEntries: { id: string; path: string }[];
  /** Ids of the removed entries and the path of their file, for the caller's follow-up (thumbnails, notifications). */
  removedEntries: { id: string; path: string }[];
  /** The absolute path of every comic the walks saw on disk, as they were when walked (added, known or unreadable alike). */
  walkedFiles: ReadonlySet<string>;
  /** Stopped through the signal before the end. */
  cancelled: boolean;
}

async function isReadableDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

/** True only when the file is certainly gone (ENOENT): any other error (permissions, I/O) keeps the entry. */
async function isMissing(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Walks every folder again: new comics are added (as a folder scan does), then the entries under
 * that folder whose file no longer exists are removed, with their credits and reading-list places.
 * Safety rules, because a removal loses the user's progress, rating and tags: a folder that can't
 * be read as a directory is skipped entirely (an unplugged drive must not empty the library), and an
 * entry goes only when `stat` says the file is gone (`ENOENT`), not merely absent from the walk,
 * which skips the subfolders it can't read. Entries outside every folder (a file added on its own)
 * are checked one by one afterwards: they go when their file is gone and the directory that held it
 * is still readable, so a vanished drive or folder keeps them. Comics inside the folders whose cover
 * is missing get it extracted (`extractCover`, asked of each of them: it makes the cover only when there
 * is none, skipping a cloud placeholder, since reading it would download it, and says whether it made one). Comics inside the folders that have no
 * `.nfo` sidecar get one written from their library information, and the existing ones get the archive's
 * facts added or brought up to date (`completeNfo()`), unless `writeNfos` is off; no other file on disk is touched.
 * With `removeMissing` false, an existing `.nfo` the walk listed is left alone, neither read nor completed.
 *
 * Each directory is read once per run (`createFolderWalker()`): a folder an earlier one's walk listed isn't
 * read again, but keeps its step, with the same additions and removals. The same listing tells which `.nfo`
 * and cover sidecars are there: a listed `.nfo` goes straight to `completeNfo()` (or, with `removeMissing`
 * false, nowhere) and a listed cover isn't asked of `extractCover`; one not listed is looked for on disk. The listing is not read again, so a file
 * added, renamed or deleted during the run may only be seen by the next one.
 *
 * The walk lists several directories and the `nfo` step handles several books at once (`DISK_CONCURRENCY`),
 * the `.nfo` files still being written one at a time.
 *
 * Every progress carries its {@link ResyncStep} (one `scan` per folder, then `nfo`, `covers` and
 * `missing`), so the bar that fills once per step can say which one it is. An aborted `signal` stops
 * the run between two directories or books, once those under way are done: what was done stays, and the summary says `cancelled`. `ignoreHiddenFolders` (the
 * user's setting, read by the caller when the run starts) says whether the walks skip the folders starting with a
 * dot; it never makes an entry go: one is removed only when its file is gone, so turning the option back on keeps
 * the books already registered from a hidden folder.
 *
 * With `removeMissing` false (the run started at launch, ADR 0039) nothing is removed, neither inside the
 * folders nor outside (no `missing` step), and the books whose file is missing get neither `.nfo` nor cover.
 * Nor are the listed `.nfo` completed: reading each of them takes minutes on a network share, so that is left
 * to a run that removes (a manual one) and to the page measure of a book not measured yet.
 *
 * The debug log gets each step's duration and counts (never a path), that of a step cut short included.
 */
export async function resyncLibrary(
  repo: LibraryRepository,
  folders: string[],
  onProgress: (progress: ScanProgress) => void,
  inspect: (filePath: string) => Promise<ArchiveSummary>,
  extractCover: (filePath: string) => Promise<boolean> = async () => false,
  writeNfos = true,
  signal?: AbortSignal,
  ignoreHiddenFolders = true,
  removeMissing = true,
): Promise<ResyncSummary> {
  /** The files the walks saw. */
  const walked = new Set<string>();
  const summary: ResyncSummary = {
    added: 0,
    removed: 0,
    failed: 0,
    failures: [],
    nfoWritten: 0,
    coversExtracted: 0,
    unreachable: 0,
    removedEntries: [],
    addedEntries: [],
    walkedFiles: walked,
    cancelled: false,
  };
  const stopped = () => signal?.aborted === true;

  const stepCount = folders.length + (writeNfos ? 1 : 0) + (removeMissing ? 2 : 1);
  let step: ResyncStep = { index: 0, count: stepCount, name: 'scan', folder: '' };
  // Each folder's scan reports its own `done`; the caller only wants the one after the last.
  const report = (progress: ScanProgress) => {
    if (progress.phase !== 'done') onProgress({ ...progress, step });
  };
  // The step being timed for the debug log, and what is counted about it.
  let timed: { label: string; since: number; details: string } | null = null;
  const endStep = () => {
    if (!timed) return;
    const ms = Math.round(performance.now() - timed.since);
    logDebug('info', 'main', `resync ${timed.label}: ${ms} ms${timed.details}${stopped() ? ' (stopped)' : ''}`);
    timed = null;
  };
  /** Moves to the next step and says so at once, even when the step has nothing to do. */
  const startStep = (name: ResyncStepName, total: number, folder = '') => {
    step = { index: step.index + 1, count: stepCount, name, folder };
    // Folders are numbered, never named.
    const label = name === 'scan' ? `scan ${step.index}/${folders.length}` : name;
    timed = { label, since: performance.now(), details: name === 'scan' ? '' : `, books=${total}` };
    report({ phase: name === 'scan' ? 'scanning' : 'importing', processed: 0, total, currentFile: folder });
  };

  const walker = createFolderWalker(ignoreHiddenFolders);
  for (const folder of folders) {
    // Ends the previous folder's step, whichever way its turn was left.
    endStep();
    if (stopped()) break;
    startStep('scan', 0, folder);
    if (!(await isReadableDirectory(folder))) {
      timed!.details = ', unreachable';
      summary.unreachable += 1;
      continue;
    }

    const found = new Set<string>();
    let covered = false;
    const scanned = await scanIntoLibrary(repo, folder, report, inspect, signal, ignoreHiddenFolders, undefined, async () => {
      const walk = await walker.walk(folder, signal);
      covered = walk.covered;
      for (const filePath of walk.files) found.add(filePath);
      return walk.files;
    });
    summary.added += scanned.added;
    summary.failed += scanned.failed;
    summary.failures.push(...scanned.failures.slice(0, MAX_REPORTED_FAILURES - summary.failures.length));
    summary.addedEntries.push(...scanned.addedEntries);
    timed!.details =
      `, files=${scanned.total} added=${scanned.added} failed=${scanned.failed}` +
      `, walk ${Math.round(scanned.walkMs)} ms${covered ? ' (already covered)' : ''}, import ${Math.round(scanned.importMs)} ms` +
      `, failed files ${Math.round(scanned.failedMs)} ms`;
    if (stopped()) break;

    for (const filePath of found) walked.add(filePath);
    if (!removeMissing) continue;
    for (const entry of repo.list()) {
      if (stopped()) break;
      if (found.has(entry.path) || !isInside(folder, entry.path)) continue;
      if (await isMissing(entry.path)) {
        repo.remove(entry.id);
        summary.removed += 1;
        summary.removedEntries.push({ id: entry.id, path: entry.path });
      }
    }
  }
  endStep();

  // Comics inside the walked folders get the `.nfo` they lack; an existing one only gets the archive's facts.
  let inFolders = stopped() ? [] : repo.list().filter((entry) => folders.some((folder) => isInside(folder, entry.path)));
  if (!removeMissing) {
    // The missing ones are still there: nothing is written beside a comic that isn't, nor is it opened.
    const checkStart = performance.now();
    let checked = 0;
    const present = [];
    for (const entry of inFolders) {
      if (walked.has(entry.path)) present.push(entry);
      else {
        checked += 1;
        if (await stat(entry.path).then(() => true, () => false)) present.push(entry);
      }
    }
    inFolders = present;
    logDebug('info', 'main', `resync presence check: ${Math.round(performance.now() - checkStart)} ms, books=${checked}`);
  }
  if (writeNfos && !stopped()) {
    startStep('nfo', inFolders.length);
    let rewritten = 0;
    let done = 0;
    /** The last book started for each `.nfo`: books sharing one take their turn, in the list's order. */
    const turns = new Map<string, Promise<void>>();
    const handleNfo = async (entry: (typeof inFolders)[number]) => {
      if (walker.sidecars.has(nfoPathFor(entry.path))) {
        // The run started at launch only creates the missing ones: it doesn't read those that are there.
        if (!removeMissing) return;
      } else if (await writeNfoIfMissing(entry)) {
        summary.nfoWritten += 1;
        return;
      }
      if (await completeNfo(entry)) rewritten += 1;
    };
    await forEachConcurrent(
      inFolders,
      DISK_CONCURRENCY,
      async (entry) => {
        report({ phase: 'importing', processed: done, total: inFolders.length, currentFile: entry.path });
        const key = foldPath(nfoPathFor(entry.path));
        const turn = (turns.get(key) ?? Promise.resolve()).then(() => handleNfo(entry));
        turns.set(key, turn);
        await turn;
        done += 1;
      },
      stopped,
    );
    timed!.details += `, rewritten=${rewritten}`;
    endStep();
  }

  // Same entries, after the removals above: the missing covers are extracted, one book at a time.
  if (!stopped()) {
    const remaining = inFolders.filter((entry) => repo.hasPath(entry.path));
    startStep('covers', remaining.length);
    for (const [index, entry] of remaining.entries()) {
      if (stopped()) break;
      report({ phase: 'importing', processed: index, total: remaining.length, currentFile: entry.path });
      // A listed sidecar is a cover: nothing to ask.
      if (walker.sidecars.has(coverSidecarPath(entry.path))) continue;
      if (await extractCover(entry.path).catch(() => false)) summary.coversExtracted += 1;
    }
    endStep();
  }

  if (removeMissing && !stopped()) {
    // Still in its stored form: its library folder has no path on this machine (not relinked yet), so its
    // file can't be looked for here, and its absence says nothing.
    const outside = repo
      .list()
      .filter((entry) => !folders.some((folder) => isInside(folder, entry.path)) && !entry.path.startsWith(ROOT_PREFIX));
    startStep('missing', outside.length);
    for (const [index, entry] of outside.entries()) {
      if (stopped()) break;
      report({ phase: 'importing', processed: index, total: outside.length, currentFile: entry.path });
      if ((await isMissing(entry.path)) && (await isReadableDirectory(path.dirname(entry.path)))) {
        repo.remove(entry.id);
        summary.removed += 1;
        summary.removedEntries.push({ id: entry.id, path: entry.path });
      }
    }
    endStep();
  }

  summary.cancelled = stopped();
  onProgress({ phase: 'done', processed: 0, total: 0, currentFile: '', step });
  return summary;
}
