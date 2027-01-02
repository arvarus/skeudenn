import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BackupResult } from '../../shared/data';
import { applyLanguage } from '../../shared/i18n';
import type { ScanProgress } from '../../shared/library';
import { FolderBookVisibility } from '../db/book-visibility';
import { LibraryFolderRepository } from '../db/library-folder-repository';
import { LibraryRepository, type MergeFile } from '../db/library-repository';
import { PathRoots } from '../db/path-roots';
import { ReadingListRepository } from '../db/reading-list-repository';
import { migrate } from '../db/schema';
import { SettingsRepository } from '../db/settings-repository';
import { StatsRepository } from '../db/stats-repository';
import { UserRepository } from '../db/user-repository';
import { createFolderMerger, matchCopies } from './folder-merge';
import { createLibraryRunLock } from './library-organization';

applyLanguage('en');

const file = (id: string, filePath: string, fileSize: number): MergeFile => ({
  id,
  path: path.resolve(filePath),
  storedPath: path.resolve(filePath),
  fileSize,
});

describe('matchCopies', () => {
  it('matches by file name, ignoring case, and size', () => {
    const result = matchCopies([file('o', '/old/a/Tintin.CBZ', 10)], [file('k', '/new/b/tintin.cbz', 10)]);
    expect(result).toEqual({ pairs: [{ keepId: 'k', dropId: 'o' }], unmatched: 0, ambiguous: 0 });
  });

  it('never matches a different or unknown size', () => {
    const result = matchCopies(
      [file('o1', '/old/a.cbz', 10), file('o2', '/old/b.cbz', 0)],
      [file('k1', '/new/a.cbz', 11), file('k2', '/new/b.cbz', 0)],
    );
    expect(result).toEqual({ pairs: [], unmatched: 2, ambiguous: 0 });
  });

  it('leaves ambiguous books untouched, on either side', () => {
    const result = matchCopies(
      [file('o1', '/old/a.cbz', 10), file('o2', '/old/b/c.cbz', 5), file('o3', '/old/d/c.cbz', 5)],
      [file('k1', '/new/x/a.cbz', 10), file('k2', '/new/y/a.cbz', 10), file('k3', '/new/c.cbz', 5)],
    );
    expect(result).toEqual({ pairs: [], unmatched: 0, ambiguous: 3 });
  });
});

describe('createFolderMerger', () => {
  let root: string;
  let OLD: string;
  let ORGANIZED: string;

  let db: DatabaseSync;
  let user: string;
  let repo: LibraryRepository;
  let folders: LibraryFolderRepository;
  let settings: SettingsRepository;
  let lists: ReadingListRepository;
  let users: UserRepository;
  let other: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'skeudenn-merge-'));
    OLD = path.join(root, 'library', 'old');
    ORGANIZED = path.join(root, 'nas', 'organized');
    mkdirSync(ORGANIZED, { recursive: true });
    db = new DatabaseSync(':memory:');
    migrate(db);
    user = 'default';
    const active = () => user;
    const roots = new PathRoots();
    const visibility = new FolderBookVisibility(db, roots);
    repo = new LibraryRepository(db, active, roots, visibility);
    folders = new LibraryFolderRepository(db, roots, active);
    settings = new SettingsRepository(db, active, folders);
    lists = new ReadingListRepository(db, active, visibility);
    users = new UserRepository(db);
    const created = users.create('Other');
    if (created.status !== 'ok') throw new Error('no user');
    other = users.list().find((profile) => profile.id !== 'default')!.id;

    folders.add(OLD);
    settings.set('libraryOrganizationFolder', ORGANIZED);
    settings.set('libraryOrganization', 'ask');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function add(folder: string, name: string, size = 100, pages = 10, onDisk = true): string {
    const filePath = path.join(folder, name);
    if (onDisk) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(filePath, 'x');
    }
    repo.register(filePath, path.parse(name).name, pages, pages, size);
    return repo.idOfPath(filePath)!;
  }

  function setup(overrides: { backup?: () => Promise<BackupResult>; compact?: () => void; batchSize?: number; pause?: () => Promise<void> } = {}) {
    const notify = vi.fn();
    const lock = createLibraryRunLock();
    const decoder = { pruneThumbnails: vi.fn(async () => undefined) };
    const backup = vi.fn(
      overrides.backup ??
        (async (): Promise<BackupResult> => ({ status: 'created', backup: { name: 'x', createdAt: '', size: 1 } })),
    );
    const compact = vi.fn(overrides.compact ?? (() => undefined));
    const merger = createFolderMerger({
      repo,
      folders,
      settings,
      decoder,
      notify,
      lock,
      backup,
      compact,
      batchSize: overrides.batchSize,
      pause: overrides.pause,
    });
    return { merger, notify, lock, decoder, backup, compact };
  }

  async function analyze(merger: ReturnType<typeof setup>['merger']) {
    const listed = merger.folders();
    if (listed.status !== 'ok') throw new Error(listed.message);
    const result = await merger.analyze(listed.folders[0].id);
    if (result.status !== 'ok') throw new Error(result.message);
    return result;
  }

  it('lists the old folders with books, whoever watches them, never the organized one', () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    user = other;
    const theirs = path.join(root, 'library', 'theirs');
    folders.add(theirs);
    add(theirs, 'b.cbz');
    user = 'default';
    const unwatched = path.join(root, 'library', 'forgotten');
    folders.add(unwatched);
    add(unwatched, 'c.cbz');
    folders.remove(unwatched);

    const listed = setup().merger.folders();

    // In any order: folders added within the same millisecond are listed by path.
    const books = listed.status === 'ok' ? listed.folders.map((folder) => [folder.path, folder.books]) : [];
    expect(books).toHaveLength(3);
    expect(books).toEqual(expect.arrayContaining([[OLD, 1], [theirs, 1], [unwatched, 1]]));
  });

  it('offers nothing while the organized library is off', () => {
    settings.set('libraryOrganization', 'off');
    expect(setup().merger.folders().status).toBe('error');
  });

  it('moves every user’s data, list places and reading time to the copy, and stops watching the folder', async () => {
    const old = add(OLD, 'Tintin.cbz', 100, 20);
    const copy = add(path.join(ORGANIZED, 'Tintin'), 'tintin.cbz', 100, 10);
    const filler = add(OLD, 'filler.cbz', 7);
    add(ORGANIZED, 'filler.cbz', 7);
    db.prepare("UPDATE library SET added_at = '2020-01-01' WHERE id = ?").run(old);
    repo.updateMetadata(old, { series: 'Tintin', volume: '1', credits: [{ firstName: '', lastName: 'Hergé', role: 'writer' }] });
    repo.updateMetadata(copy, { volume: '2' });
    repo.updateProgress(old, 19);
    repo.updateRating(old, 5);
    repo.updateTags(old, ['Lu']);
    user = other;
    folders.add(OLD);
    repo.updateProgress(old, 3);
    repo.updateRating(old, 2);
    repo.updateRating(copy, 4);
    user = 'default';
    const list = lists.create('Mine');
    if (list.status !== 'ok') throw new Error('no list');
    const listId = lists.list()[0].id;
    lists.addEntry(listId, filler);
    lists.addEntry(listId, old);
    new StatsRepository(db, () => 'default').addReadingTime(old, 60);
    const { merger, notify, backup, compact, decoder, lock } = setup();
    const progress: ScanProgress[] = [];

    const analysis = await analyze(merger);
    expect(analysis).toMatchObject({ matched: 2, unmatched: 0, ambiguous: 0 });
    expect(backup).not.toHaveBeenCalled();
    const result = await merger.merge(analysis.token, (event) => progress.push(event));

    expect(result).toEqual({
      status: 'ok',
      merged: 2,
      remaining: 0,
      unwatched: true,
      stillWalked: false,
      compactionFailed: false,
      cancelled: false,
    });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(decoder.pruneThumbnails).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls.map(([change]) => change.scope)).toEqual(['library', 'readingLists']);
    expect(progress.at(-1)?.phase).toBe('done');
    expect(lock.busy()).toBe(false);
    expect(repo.mergeFiles()).toHaveLength(2);
    expect(repo.get(copy)).toMatchObject({
      series: 'Tintin',
      volume: '2',
      currentPage: 9,
      rating: 5,
      tags: ['Lu'],
      addedAt: '2020-01-01',
      credits: [{ lastName: 'Hergé' }],
    });
    // Kept inside the copy's page count in the database too, not only when read.
    expect(db.prepare('SELECT MAX(current_page) AS page FROM user_books WHERE library_id = ?').get(copy)).toEqual({ page: 9 });
    expect(lists.list()[0].entryIds[1]).toBe(copy);
    expect(db.prepare('SELECT library_id FROM reading_sessions').all()).toEqual([{ library_id: copy }]);
    expect(db.prepare('SELECT COUNT(*) AS count FROM user_library_folders WHERE folder_id IN (SELECT id FROM library_folders WHERE path = ?)').get(OLD)).toEqual({ count: 0 });
    user = other;
    expect(repo.get(copy)).toMatchObject({ currentPage: 3, rating: 4 });
  });

  it('stops watching the folder although books remain, which its watchers still see', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const alone = add(OLD, 'alone.cbz', 3);
    const nested = path.join(OLD, 'nested');
    user = other;
    folders.add(nested);
    const theirs = add(nested, 'theirs.cbz', 4);
    user = 'default';
    repo.adoptRoots();
    const { merger } = setup();

    const result = await merger.merge((await analyze(merger)).token);

    expect(result).toMatchObject({ merged: 1, remaining: 2, unwatched: true });
    expect(folders.watches().filter((watch) => watch.folderId !== folders.organizedId())).toEqual([]);
    expect(repo.get(alone)).not.toBeNull();
    expect(repo.get(theirs)).not.toBeNull();
    user = other;
    // Only what they saw through the folder they watched.
    expect(repo.get(theirs)).not.toBeNull();
    expect(repo.get(alone)).toBeNull();
  });

  it('touches no watch when nothing is merged', async () => {
    add(OLD, 'a.cbz');
    const gone = add(ORGANIZED, 'a.cbz');
    const { merger, compact } = setup();
    const { token } = await analyze(merger);
    repo.remove(gone);

    expect(await merger.merge(token)).toMatchObject({ merged: 0, remaining: 1, unwatched: false, stillWalked: false });
    expect(folders.list()).toContain(OLD);
    expect(compact).not.toHaveBeenCalled();
  });

  it('leaves the folder unwatched and listed when the run fails after a first batch', async () => {
    for (const [name, size] of [['a.cbz', 1], ['b.cbz', 2]] as const) {
      add(OLD, name, size);
      add(ORGANIZED, name, size);
    }
    const original = repo.mergeBatch.bind(repo);
    let calls = 0;
    vi.spyOn(repo, 'mergeBatch').mockImplementation((...parameters) => {
      if (++calls === 2) throw new Error('dropped');
      return original(...parameters);
    });
    const { merger, notify } = setup({ batchSize: 1 });

    const result = await merger.merge((await analyze(merger)).token);

    expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('No user watches') });
    expect(folders.list()).not.toContain(OLD);
    const listed = merger.folders();
    expect(listed.status === 'ok' && listed.folders.map((folder) => folder.books)).toEqual([1]);
    expect(notify).toHaveBeenCalled();
  });

  it('never merges into a copy whose file is gone', async () => {
    const stale = add(OLD, 'a.cbz', 1);
    add(ORGANIZED, 'a.cbz', 1, 10, false);
    add(OLD, 'b.cbz', 2);
    add(path.join(ORGANIZED, 'gone'), 'b.cbz', 2, 10, false);
    const live = add(ORGANIZED, 'b.cbz', 2);
    const { merger } = setup();

    const analysis = await analyze(merger);

    expect(analysis).toMatchObject({ matched: 1, unmatched: 0, ambiguous: 0, missing: 1 });
    await merger.merge(analysis.token);
    const left = repo.mergeFiles().map((entry) => entry.id);
    expect(left).toContain(stale);
    expect(left).toContain(live);
  });

  it('drops a pair whose copy lost its file since the analysis', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger } = setup();
    const { token } = await analyze(merger);
    rmSync(path.join(ORGANIZED, 'a.cbz'));

    expect(await merger.merge(token)).toMatchObject({ merged: 0, unwatched: false });
    expect(repo.mergeFiles()).toHaveLength(2);
  });

  it('is refused while the organized folder can’t be reached', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger, backup } = setup();
    const { token } = await analyze(merger);
    rmSync(ORGANIZED, { recursive: true });

    const listed = merger.folders();
    const id = listed.status === 'ok' ? listed.folders[0].id : '';
    expect(await merger.analyze(id)).toMatchObject({ status: 'error', message: expect.stringContaining('organized') });
    expect(await merger.merge(token)).toMatchObject({ status: 'error' });
    expect(backup).not.toHaveBeenCalled();
  });

  it('reports the copies’ paths, never the old books’', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger } = setup();
    const progress: ScanProgress[] = [];

    await merger.merge((await analyze(merger)).token, (event) => progress.push(event));

    expect(progress[0].currentFile).toBe(path.join(ORGANIZED, 'a.cbz'));
  });

  it('keeps the page reached when the copy’s page count is unknown', async () => {
    const old = add(OLD, 'a.cbz', 100, 10);
    const copy = add(ORGANIZED, 'a.cbz', 100, 0);
    repo.updateProgress(old, 7);
    const { merger } = setup();

    await merger.merge((await analyze(merger)).token);

    expect(db.prepare('SELECT current_page FROM user_books WHERE library_id = ?').get(copy)).toEqual({ current_page: 7 });
  });

  it('handles an organized folder inside the old one', async () => {
    settings.set('libraryOrganizationFolder', path.join(OLD, 'organized'));
    add(OLD, 'a.cbz');
    const copy = add(path.join(OLD, 'organized'), 'a.cbz');
    const { merger } = setup();

    const result = await merger.merge((await analyze(merger)).token);

    expect(result).toMatchObject({ merged: 1, remaining: 0, unwatched: true });
    expect(repo.mergeFiles().map((entry) => entry.id)).toEqual([copy]);
  });

  it('says when a watched folder around the old one would bring its books back', async () => {
    folders.add(path.dirname(OLD));
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger } = setup();
    const listed = merger.folders();
    const old = listed.status === 'ok' ? listed.folders.find((folder) => folder.path === OLD)! : null;
    const analysis = await merger.analyze(old!.id);
    if (analysis.status !== 'ok') throw new Error(analysis.message);

    expect(await merger.merge(analysis.token)).toMatchObject({ merged: 1, stillWalked: true });
  });

  it('stops between two books, leaving what was merged consistent', async () => {
    for (const name of ['a.cbz', 'b.cbz', 'c.cbz']) {
      add(OLD, name, name.charCodeAt(0));
      add(ORGANIZED, name, name.charCodeAt(0));
    }
    let batches = 0;
    const context = setup({
      batchSize: 1,
      pause: async () => {
        if (++batches === 2) context.lock.cancel();
      },
    });

    const result = await context.merger.merge((await analyze(context.merger)).token);

    expect(result).toMatchObject({ merged: 1, remaining: 2, unwatched: true, cancelled: true });
    expect(repo.mergeFiles()).toHaveLength(5);
    expect(context.compact).toHaveBeenCalledTimes(1);
    expect(context.lock.busy()).toBe(false);
  });

  it('merges nothing when the backup fails', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger, notify, compact } = setup({ backup: async () => ({ status: 'error', message: 'disk full' }) });

    const result = await merger.merge((await analyze(merger)).token);

    expect(result).toMatchObject({ status: 'error', message: expect.stringContaining('disk full') });
    expect(repo.mergeFiles()).toHaveLength(2);
    expect(notify).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
    expect(folders.list()).toContain(OLD);
  });

  it('only merges the pairs of the analysis that still hold, and takes a token once', async () => {
    add(OLD, 'a.cbz');
    const gone = add(ORGANIZED, 'a.cbz');
    add(OLD, 'b.cbz', 5);
    add(ORGANIZED, 'b.cbz', 5);
    const { merger } = setup();
    const { token } = await analyze(merger);
    repo.remove(gone);
    // Appeared since the analysis: not part of it.
    add(OLD, 'c.cbz', 6);
    add(ORGANIZED, 'c.cbz', 6);

    expect(await merger.merge(token)).toMatchObject({ merged: 1, remaining: 2 });
    expect(await merger.merge(token)).toMatchObject({ status: 'error' });
  });

  it('refuses to run while another run holds the lock, keeping the analysis', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger, lock, backup } = setup();
    const { token } = await analyze(merger);
    lock.tryStart('resync');

    expect(await merger.merge(token)).toMatchObject({ status: 'error' });
    expect(backup).not.toHaveBeenCalled();
    lock.end();
    expect(await merger.merge(token)).toMatchObject({ merged: 1 });
  });

  it('is still a success when the database can’t be compacted', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger } = setup({
      compact: () => {
        throw new Error('full');
      },
    });

    expect(await merger.merge((await analyze(merger)).token)).toMatchObject({ status: 'ok', merged: 1, compactionFailed: true });
  });

  it('compacts a real database', async () => {
    add(OLD, 'a.cbz');
    add(ORGANIZED, 'a.cbz');
    const { merger } = setup({ compact: () => db.exec('VACUUM') });

    expect(await merger.merge((await analyze(merger)).token)).toMatchObject({ compactionFailed: false });
  });
});
