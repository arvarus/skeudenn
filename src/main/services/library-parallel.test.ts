import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScanProgress } from '../../shared/library';
import { DISK_CONCURRENCY } from '../concurrency';
import { LibraryRepository } from '../db/library-repository';
import { migrate } from '../db/schema';
import { collectComicFiles } from './library-scanner';
import { resyncLibrary } from './library-sync';
import { completeNfo, writeNfo, writeNfoIfMissing, type NfoEntry } from './nfo';

/** Directory listings and `lstat` calls under way, and the most there were at once. */
const disk = vi.hoisted(() => ({ readdir: { running: 0, most: 0 }, lstat: { running: 0, most: 0 } }));

// Every listing and `lstat` takes a while, as on a network share, longer or shorter from one path to the next.
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const slowed = <A extends unknown[], R>(gauge: { running: number; most: number }, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      gauge.running += 1;
      gauge.most = Math.max(gauge.most, gauge.running);
      try {
        await new Promise((resolve) => setTimeout(resolve, String(args[0]).length % 4));
        return await call(...args);
      } finally {
        gauge.running -= 1;
      }
    };
  return {
    ...original,
    readdir: slowed(disk.readdir, original.readdir as (...args: unknown[]) => Promise<unknown>),
    lstat: slowed(disk.lstat, original.lstat as (...args: unknown[]) => Promise<unknown>),
  };
});

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
  disk.readdir.most = 0;
  disk.lstat.most = 0;
});

async function tree(files: string[]): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'skeudenn-parallel-'));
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
const number = (index: number) => String(index).padStart(2, '0');
const names = async (root: string) => (await readdir(root, { recursive: true })).map(String);

const entry = (comic: string, title: string): NfoEntry => ({
  path: comic,
  title,
  series: null,
  volume: null,
  releaseDate: null,
  language: null,
  credits: [],
  pageCount: 10,
  fileCount: 10,
  fileSize: 0,
  avgPageWidth: 100,
  avgPageHeight: 200,
});

describe('parallel folder walk', () => {
  it('gives the files in the order of a walk of one directory at a time, listing a few at once', async () => {
    const expected: string[] = [];
    for (let folder = 0; folder < 20; folder += 1) {
      expected.push(`${number(folder)}/a.cbz`, `${number(folder)}/m/deep.cbz`, `${number(folder)}/z.cbz`);
    }
    expected.push('last.cbz');
    const root = await tree([...expected].reverse());

    const found = await collectComicFiles(root);

    expect(found).toEqual(expected.map((file) => path.join(root, file)));
    expect(disk.readdir.most).toBe(DISK_CONCURRENCY);
  });

  it('lists no more directories once stopped', async () => {
    const root = await tree(Array.from({ length: 30 }, (_, index) => `${number(index)}/a.cbz`));
    const controller = new AbortController();
    const walk = collectComicFiles(root, true, controller.signal);
    // Stops once the root has been asked for.
    controller.abort();

    expect((await walk).length).toBeLessThan(30);
    expect(disk.readdir.running).toBe(0);
  });
});

describe('parallel nfo step', () => {
  const books = Array.from({ length: 30 }, (_, index) => `${number(index)}.cbz`);

  it('handles a few books at once, counting them as they are done', async () => {
    const root = await tree(books);
    const progress: ScanProgress[] = [];

    const summary = await resyncLibrary(repository(), [root], (item) => progress.push(item), inspect);

    expect(summary.nfoWritten).toBe(30);
    expect(disk.lstat.most).toBe(DISK_CONCURRENCY);
    const processed = progress.filter((item) => item.step?.name === 'nfo').map((item) => item.processed);
    expect(processed).toEqual([...processed].sort((a, b) => a - b));
  });

  it('finishes the books under way before a stopped run resolves', async () => {
    const root = await tree(books);
    const controller = new AbortController();

    const summary = await resyncLibrary(
      repository(),
      [root],
      (item) => {
        if (item.step?.name === 'nfo' && item.processed > 0) controller.abort();
      },
      inspect,
      undefined,
      true,
      controller.signal,
    );

    expect(summary.cancelled).toBe(true);
    const after = await names(root);
    const written = after.filter((name) => name.endsWith('.nfo')).length;
    expect(written).toBe(summary.nfoWritten);
    expect(written).toBeLessThan(30);
    expect(after.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('gives a shared .nfo to the first of the two books, without the facts of either', async () => {
    const root = await tree(['Tome.cbr', 'Tome.cbz']);
    const repo = repository();
    repo.register(path.join(root, 'Tome.cbr'), 'from the cbr', 10, 10, 0, { width: 100, height: 200 });
    repo.register(path.join(root, 'Tome.cbz'), 'from the cbz', 10, 10, 0, { width: 100, height: 200 });
    const first = repo.list()[0].title;

    const summary = await resyncLibrary(repo, [root], () => undefined, inspect);

    expect(summary.nfoWritten).toBe(1);
    const nfo = await readFile(path.join(root, 'Tome.nfo'), 'utf8');
    expect(nfo).toContain(`<title>${first}</title>`);
    expect(nfo).not.toContain('<skeudenn');
  });
});

describe('concurrent .nfo writers', () => {
  it('creates a missing file once', async () => {
    const root = await tree(['a.cbz']);
    const comic = path.join(root, 'a.cbz');

    const created = await Promise.all([writeNfoIfMissing(entry(comic, 'first')), writeNfoIfMissing(entry(comic, 'second'))]);

    expect(created.filter(Boolean)).toHaveLength(1);
  });

  it('keeps what a save wrote while the file was being completed', async () => {
    const root = await tree(['a.cbz']);
    const comic = path.join(root, 'a.cbz');
    // Facts need a comic of the size they record.
    await writeFile(comic, 'x');
    await writeFile(path.join(root, 'a.nfo'), '<book>\n  <title>old</title>\n</book>\n');

    // The completion looks at the file before the save's turn comes to an end.
    await Promise.all([completeNfo({ ...entry(comic, 'old'), fileSize: 1 }), writeNfo({ ...entry(comic, 'new'), fileSize: 1 })]);

    const nfo = await readFile(path.join(root, 'a.nfo'), 'utf8');
    expect(nfo).toContain('<title>new</title>');
    expect(nfo).toContain('<skeudenn');
    expect((await names(root)).sort()).toEqual(['a.cbz', 'a.nfo']);
  });
});
