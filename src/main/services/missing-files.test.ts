import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LibraryRepository } from '../db/library-repository';
import { migrate } from '../db/schema';
import { setDebugSink } from '../logging/debug-log';
import { createLibraryRunLock } from './library-organization';
import { createMissingFilesCheck, findMissingFiles, type MissingFilesFs } from './missing-files';

const roots: string[] = [];

afterEach(async () => {
  setDebugSink(null);
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

async function tree(files: string[]): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'skeudenn-missing-'));
  roots.push(root);
  for (const file of files) {
    const fullPath = path.join(root, file);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, '');
  }
  return root;
}

const realFs: MissingFilesFs = {
  stat: (filePath) => stat(filePath),
  readdir: (directory) => readdir(directory, { withFileTypes: true }),
};

const systemError = (code: string) => Object.assign(new Error(code), { code });

const entry = (file: string) => ({ id: path.basename(file), path: file });

describe('findMissingFiles', () => {
  it('tells a deleted file from one whose folder is gone, and never lists a present one', async () => {
    const root = await tree(['here.cbz']);
    const found = await findMissingFiles(
      ['here.cbz', 'deleted.cbz', path.join('gone-folder', 'lost.cbz')].map((file) => entry(path.join(root, file))),
    );
    expect([...found]).toEqual(
      expect.arrayContaining([
        ['deleted.cbz', 'deleted'],
        ['lost.cbz', 'inaccessible'],
      ]),
    );
    expect(found.has('here.cbz')).toBe(false);
  });

  it('leaves out the books of a folder not linked on this machine', async () => {
    const found = await findMissingFiles([{ id: 'a', path: 'root:1234/a.cbz' }]);
    expect(found.size).toBe(0);
  });

  it('lists an unreachable drive as inaccessible without asking for each of its files', async () => {
    const statCalls = vi.fn(async () => Promise.reject(systemError('ENOENT')));
    const listCalls = vi.fn(async () => Promise.reject(systemError('ENOENT')));
    const files = ['one/a.cbz', 'one/b.cbz', 'two/c.cbz', 'three/d.cbz', 'four/e.cbz'];
    const found = await findMissingFiles(
      files.map((file) => entry(path.resolve('/unplugged', file))),
      { stat: statCalls, readdir: listCalls },
    );
    expect([...found.values()]).toEqual(Array(5).fill('inaccessible'));
    // Only the root is asked about, and once the root is known dead the other folders aren't listed.
    expect(statCalls.mock.calls.length).toBeLessThanOrEqual(2);
    expect(listCalls.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('calls a permission or I/O error inaccessible, on the file as on its folder', async () => {
    const root = await tree(['present.cbz']);
    const locked = path.join(root, 'locked.cbz');
    const fs: MissingFilesFs = {
      ...realFs,
      stat: (filePath) => (filePath === locked ? Promise.reject(systemError('EACCES')) : realFs.stat(filePath)),
    };
    const found = await findMissingFiles([entry(locked)], fs);
    expect(found.get('locked.cbz')).toBe('inaccessible');

    // A folder that can't be listed: a file still seen is present, a missing one can't be called deleted.
    const unlistable: MissingFilesFs = { ...realFs, readdir: () => Promise.reject(systemError('EPERM')) };
    const other = await findMissingFiles(
      [entry(path.join(root, 'present.cbz')), entry(path.join(root, 'absent.cbz'))],
      unlistable,
    );
    expect([...other]).toEqual([['absent.cbz', 'inaccessible']]);
  });

  it('only stats and lists, so that a cloud placeholder is never downloaded nor listed', async () => {
    const root = await tree(['online-only.cbz']);
    const calls = vi.fn(realFs.stat);
    const found = await findMissingFiles([entry(path.join(root, 'online-only.cbz'))], { ...realFs, stat: calls });
    expect(found.size).toBe(0);
    expect(calls).not.toHaveBeenCalled();
  });
});

async function setup(files: string[], missing: string[], fs?: MissingFilesFs) {
  const root = await tree(files);
  const db = new DatabaseSync(':memory:');
  migrate(db);
  const repo = new LibraryRepository(db);
  for (const file of [...files, ...missing]) repo.register(path.join(root, file), path.basename(file, '.cbz'), 10, 10, 0);
  const lock = createLibraryRunLock();
  const notify = vi.fn();
  const announce = vi.fn();
  const removeThumbnail = vi.fn(async () => undefined);
  const check = createMissingFilesCheck({ repo, decoder: { removeThumbnail }, notify, lock, announce, fs });
  const id = (file: string) => repo.files().find((book) => book.path === path.join(root, file))!.id;
  return { root, repo, lock, notify, announce, removeThumbnail, check, id };
}

describe('createMissingFilesCheck', () => {
  it('announces the missing books once and hands them out once', async () => {
    const { check, announce, id } = await setup(['here.cbz'], ['gone.cbz']);
    await check.check();
    expect(announce).toHaveBeenCalledTimes(1);
    const taken = check.take();
    expect(taken?.books).toMatchObject([{ id: id('gone.cbz'), title: 'gone', kind: 'deleted' }]);
    expect(check.take()).toBeNull();
  });

  it('keeps for their owner the books the current user does not see', async () => {
    const root = await tree([]);
    const db = new DatabaseSync(':memory:');
    migrate(db);
    let user = 'default';
    // The second user sees only the shared book.
    const repo = new LibraryRepository(db, () => user, undefined, {
      condition: (id) => ({ sql: 'instr(l.path, ?) > 0', params: [id === 'default' ? '' : 'shared'] }),
    });
    for (const name of ['shared.cbz', 'mine.cbz']) repo.register(path.join(root, name), name, 10, 10, 0);
    const check = createMissingFilesCheck({
      repo,
      decoder: { removeThumbnail: async () => undefined },
      notify: vi.fn(),
      lock: createLibraryRunLock(),
      announce: vi.fn(),
    });
    await check.check();

    user = 'other';
    const theirs = check.take();
    expect(theirs?.books.map((book) => book.title)).toEqual(['shared.cbz']);
    expect(check.take()).toBeNull();

    user = 'default';
    const mine = check.take();
    expect(mine?.books.map((book) => book.title)).toEqual(['mine.cbz']);
    const removed = await check.remove(mine?.token ?? '', mine?.books.map((book) => book.id) ?? []);
    expect(removed).toMatchObject({ status: 'ok', removed: 1 });
  });

  it('says nothing when every file is there', async () => {
    const { check, announce } = await setup(['here.cbz'], []);
    await check.check();
    expect(announce).not.toHaveBeenCalled();
    expect(check.take()).toBeNull();
  });

  it('records how the check ended in the debug log: counts, never the books', async () => {
    const lines: string[] = [];
    setDebugSink((level, source, message) => lines.push(`${level} ${source} ${message}`));
    const { check } = await setup(['here.cbz'], ['gone.cbz', path.join('gone-folder', 'lost.cbz')]);
    await check.check();
    expect(lines).toContainEqual(
      expect.stringMatching(/^info main missing files check: deleted=1 inaccessible=1 files=3 in \d+ ms$/),
    );
    expect(lines.join()).not.toContain('.cbz');
  });

  it('removes exactly the chosen books from the database, announces it and touches no file', async () => {
    const { check, repo, root, notify, removeThumbnail, id } = await setup(['here.cbz'], ['gone.cbz', 'other.cbz']);
    await writeFile(path.join(root, 'gone.nfo'), '<title>Gone</title>');
    await check.check();
    const { token } = check.take()!;
    const gone = id('gone.cbz');

    // `here.cbz` wasn't offered: it can't be removed through this check.
    const result = await check.remove(token, [gone, id('here.cbz')]);

    expect(result).toEqual({ status: 'ok', removed: 1, kept: 0 });
    expect(repo.files().map((book) => book.title).sort()).toEqual(['here', 'other']);
    expect(notify.mock.calls).toEqual([[{ scope: 'library', removed: [gone] }], [{ scope: 'readingLists' }]]);
    expect(removeThumbnail).toHaveBeenCalledWith(path.join(root, 'gone.cbz'));
    expect((await readdir(root)).sort()).toEqual(['gone.nfo', 'here.cbz']);
  });

  it('keeps a book whose file came back, or whose entry moved, since the check', async () => {
    const { check, repo, root, id } = await setup(['here.cbz'], ['back.cbz', 'moved.cbz']);
    await check.check();
    const { token } = check.take()!;
    const ids = [id('back.cbz'), id('moved.cbz')];
    await writeFile(path.join(root, 'back.cbz'), '');
    repo.updatePath(ids[1], path.join(root, 'elsewhere.cbz'));

    expect(await check.remove(token, ids)).toEqual({ status: 'ok', removed: 0, kept: 2 });
    expect(repo.files()).toHaveLength(3);
  });

  it('keeps a book offered as deleted whose folder has become unreachable', async () => {
    let unplugged = false;
    const { check, id } = await setup(['here.cbz'], ['gone.cbz'], {
      stat: (filePath) => (unplugged ? Promise.reject(systemError('ENOENT')) : realFs.stat(filePath)),
      readdir: (directory) => (unplugged ? Promise.reject(systemError('ENOENT')) : realFs.readdir(directory)),
    });
    await check.check();
    const { token } = check.take()!;
    unplugged = true;

    expect(await check.remove(token, [id('gone.cbz')])).toEqual({ status: 'ok', removed: 0, kept: 1 });
  });

  it('refuses while another run holds the lock, and stays usable after it', async () => {
    const { check, lock, id } = await setup(['here.cbz'], ['gone.cbz']);
    await check.check();
    const { token } = check.take()!;
    lock.tryStart('organize');

    expect((await check.remove(token, [id('gone.cbz')])).status).toBe('error');
    lock.end();
    expect(await check.remove(token, [id('gone.cbz')])).toEqual({ status: 'ok', removed: 1, kept: 0 });
    // Used up.
    expect((await check.remove(token, [])).status).toBe('error');
  });

  it('waits for the run in progress, then looks', async () => {
    const { check, lock, announce } = await setup(['here.cbz'], ['gone.cbz']);
    lock.tryStart('resync');
    const done = check.check();
    await Promise.resolve();
    expect(announce).not.toHaveBeenCalled();
    lock.end();
    await done;
    expect(announce).toHaveBeenCalledTimes(1);
  });

  it('does not offer a book that a run started during the check was moving', async () => {
    let move: (() => void) | null = null;
    const { check, repo, root, lock, announce } = await setup(['here.cbz'], ['moving.cbz'], {
      stat: realFs.stat,
      readdir: (directory) => {
        move?.();
        move = null;
        return realFs.readdir(directory);
      },
    });
    const id = repo.files().find((book) => book.title === 'moving')!.id;
    move = () => {
      // The organizer takes the lock while the check looks, and records the new place before it releases it.
      lock.tryStart('organize');
      setTimeout(() => {
        repo.updatePath(id, path.join(root, 'here2.cbz'));
        lock.end();
      }, 20);
    };
    await writeFile(path.join(root, 'here2.cbz'), '');

    await check.check();

    expect(announce).not.toHaveBeenCalled();
  });

  it('does not hold the lock while it looks', async () => {
    let free = false;
    const { check, lock } = await setup(['here.cbz'], [], {
      stat: realFs.stat,
      readdir: (directory) => {
        free = !lock.busy();
        return realFs.readdir(directory);
      },
    });
    await check.check();
    expect(free).toBe(true);
  });
});
