// The disk and database work of a resynchronization: one read per directory, and the listing reused for the sidecars.
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { LibraryRepository } from '../db/library-repository';
import { migrate } from '../db/schema';
import { setDebugSink } from '../logging/debug-log';
import { createFolderWalker } from './library-scanner';
import { resyncLibrary } from './library-sync';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: vi.fn(actual.readdir),
    lstat: vi.fn(actual.lstat),
    open: vi.fn(actual.open),
    readFile: vi.fn(actual.readFile),
  };
});

const roots: string[] = [];

afterEach(async () => {
  setDebugSink(null);
  vi.mocked(readdir).mockClear();
  vi.mocked(lstat).mockClear();
  vi.mocked(open).mockClear();
  vi.mocked(readFile).mockClear();
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

async function tree(files: string[]): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'skeudenn-walk-'));
  roots.push(root);
  for (const file of files) {
    const fullPath = path.join(root, file);
    await mkdir(path.dirname(fullPath), { recursive: true });
    await writeFile(fullPath, '');
  }
  return root;
}

function repository(): LibraryRepository {
  const db = new DatabaseSync(':memory:');
  migrate(db);
  return new LibraryRepository(db);
}

const inspect = async () => ({ pageCount: 10, fileCount: 10 });
const noProgress = () => undefined;
const names = (repo: LibraryRepository) => repo.list().map((entry) => path.basename(entry.path)).sort();

/** The directories read from disk, once per read. */
const reads = () => vi.mocked(readdir).mock.calls.map(([directory]) => String(directory)).sort();

describe('resyncLibrary walks', () => {
  it('reads each directory once, and asks no id for the files it knows', async () => {
    const root = await tree(['a.cbz', 'sub/b.cbz']);
    const repo = repository();
    repo.register(path.join(root, 'a.cbz'), 'a', 10, 10, 0);
    repo.register(path.join(root, 'sub', 'b.cbz'), 'b', 10, 10, 0);
    const idOfPath = vi.spyOn(repo, 'idOfPath');

    await resyncLibrary(repo, [root], noProgress, inspect);

    expect(reads()).toEqual([root, path.join(root, 'sub')]);
    expect(idOfPath).not.toHaveBeenCalled();
  });

  it.each(['parent first', 'child first'])('reads nested folders once (%s), with the same result', async (order) => {
    const root = await tree(['a.cbz', 'sub/b.cbz', 'sub/deep/c.cbz']);
    const sub = path.join(root, 'sub');
    const repo = repository();
    repo.register(path.join(sub, 'gone.cbz'), 'gone', 10, 10, 0);
    const lines: string[] = [];
    setDebugSink((_level, _source, message) => lines.push(message));

    const folders = order === 'parent first' ? [root, sub] : [sub, root];
    const summary = await resyncLibrary(repo, folders, noProgress, inspect);

    expect(reads()).toEqual([root, sub, path.join(sub, 'deep')]);
    expect(summary).toMatchObject({ added: 3, removed: 1, failed: 0, unreachable: 0, nfoWritten: 3 });
    expect(names(repo)).toEqual(['a.cbz', 'b.cbz', 'c.cbz']);
    const scans = lines.filter((line) => line.startsWith('resync scan'));
    expect(scans.map((line) => line.includes('(already covered)'))).toEqual([false, order === 'parent first']);
  });

  it.each(['.hidden', '.deletedBySkeudenn'])('still walks a folder the outer walk does not enter (%s)', async (name) => {
    const root = await tree(['a.cbz', `${name}/b.cbz`]);
    const inner = path.join(root, name);
    const repo = repository();
    repo.register(path.join(inner, 'gone.cbz'), 'gone', 10, 10, 0);

    const summary = await resyncLibrary(repo, [root, inner], noProgress, inspect);

    expect(reads()).toEqual([root, inner]);
    expect(summary).toMatchObject({ added: 2, removed: 1 });
  });

  it('still walks a folder reached through a link', async () => {
    const root = await tree(['a.cbz']);
    const target = await tree(['b.cbz']);
    const link = path.join(root, 'link');
    // A junction on Windows, which needs no privilege; the type is ignored elsewhere.
    await symlink(target, link, 'junction');

    const summary = await resyncLibrary(repository(), [root, link], noProgress, inspect);

    expect(reads()).toEqual([root, link].sort());
    expect(summary.added).toBe(2);
  });

  it('reads again a subfolder the outer walk could not read', async () => {
    const root = await tree(['a.cbz', 'sub/b.cbz']);
    const sub = path.join(root, 'sub');
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let denied = false;
    vi.mocked(readdir).mockImplementation((async (directory: string, options: { withFileTypes: true }) => {
      if (directory === sub && !denied) {
        denied = true;
        throw new Error('EACCES');
      }
      return actual.readdir(directory, options);
    }) as unknown as typeof readdir);
    try {
      const summary = await resyncLibrary(repository(), [root, sub], noProgress, inspect);

      expect(summary.added).toBe(2);
      expect(reads()).toEqual([root, sub, sub]);
    } finally {
      vi.mocked(readdir).mockImplementation(actual.readdir);
    }
  });
});

describe('createFolderWalker letter case', () => {
  // Elsewhere two spellings are two folders.
  it.skipIf(process.platform !== 'win32')('reuses the listing under another spelling, keeping the paths as asked', async () => {
    const root = await tree(['sub/a.cbz']);
    const walker = createFolderWalker();
    await walker.walk(root);
    vi.mocked(readdir).mockClear();
    const spelled = path.join(root, 'SUB');

    expect(await walker.walk(spelled)).toEqual({ files: [path.join(spelled, 'a.cbz')], covered: true });
    expect(reads()).toEqual([]);
  });
});

describe('resyncLibrary sidecars', () => {
  it.each([
    ['at launch', false],
    ['manual', true],
  ])('creates the missing .nfo, and reads the listed ones only in a manual run (%s)', async (_run, removeMissing) => {
    const root = await tree(['a.cbz', 'b.cbz']);
    const listed = path.join(root, 'a.nfo');
    // A measured book whose .nfo lacks the facts.
    await writeFile(path.join(root, 'a.cbz'), '12345');
    await writeFile(listed, '<book><title>Mien</title></book>');
    const repo = repository();
    repo.register(path.join(root, 'a.cbz'), 'a', 10, 10, 5, { width: 100, height: 200 });
    const lines: string[] = [];
    setDebugSink((_level, _source, message) => lines.push(message));
    vi.mocked(readFile).mockClear();

    const summary = await resyncLibrary(
      repo,
      [root],
      noProgress,
      inspect,
      undefined,
      true,
      undefined,
      true,
      removeMissing,
    );

    expect(summary.nfoWritten).toBe(1);
    expect(await lstat(path.join(root, 'b.nfo'))).toBeTruthy();
    const touched = [lstat, open, readFile].flatMap((mock) => vi.mocked(mock).mock.calls.map(([file]) => String(file)));
    expect(touched.includes(listed)).toBe(removeMissing);
    expect((await readFile(listed, 'utf8')).includes('<skeudenn ')).toBe(removeMissing);
    const step = lines.find((line) => line.startsWith('resync nfo'));
    expect(step).toContain(`rewritten=${removeMissing ? 1 : 0}`);
  });

  it('neither looks for a listed .nfo nor asks for a listed cover', async () => {
    const root = await tree(['a.cbz', 'b.cbz', 'a.nfo', 'a.cover.webp']);
    const repo = repository();
    const asked: string[] = [];

    const summary = await resyncLibrary(repo, [root], noProgress, inspect, async (file) => {
      asked.push(path.basename(file));
      return true;
    });

    expect(summary).toMatchObject({ nfoWritten: 1, coversExtracted: 1 });
    expect(asked).toEqual(['b.cbz']);
    const looked = vi.mocked(lstat).mock.calls.map(([file]) => path.basename(String(file)));
    expect(looked).not.toContain('a.nfo');
    expect(looked).toContain('b.nfo');
  });

  it('looks on disk for the sidecars that appeared after the walk', async () => {
    const root = await tree(['a.cbz']);
    const asked: string[] = [];

    const summary = await resyncLibrary(
      repository(),
      [root],
      noProgress,
      async () => {
        await writeFile(path.join(root, 'a.nfo'), '<title>Mien</title>');
        await writeFile(path.join(root, 'a.cover.webp'), '');
        return inspect();
      },
      async (file) => {
        asked.push(path.basename(file));
        return false;
      },
    );

    expect(summary.nfoWritten).toBe(0);
    expect(asked).toEqual(['a.cbz']);
    expect(await readFile(path.join(root, 'a.nfo'), 'utf8')).toBe('<title>Mien</title>');
  });

  it('does not take a sidecar spelled in another case for the expected one', async () => {
    const root = await tree(['a.cbz', 'a.NFO', 'a.COVER.WEBP']);
    // Whether the file system says the expected .nfo is there: it does where case is ignored.
    const there = await lstat(path.join(root, 'a.nfo')).then(() => true, () => false);
    const asked: string[] = [];

    const summary = await resyncLibrary(repository(), [root], noProgress, inspect, async (file) => {
      asked.push(path.basename(file));
      return false;
    });

    expect(summary.nfoWritten).toBe(there ? 0 : 1);
    expect(asked).toEqual(['a.cbz']);
  });
});
