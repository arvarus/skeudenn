import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { completeNfo, nfoPathFor, writeNfo } from './nfo';

// What happens to the library's files while the new `.nfo` is being written: run at the flush, just before
// the last checks and the rename.
const meanwhile = vi.hoisted(() => ({ run: null as null | (() => Promise<unknown>), flushes: 0 }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const sync = file.sync.bind(file);
      file.sync = async () => {
        await sync();
        meanwhile.flushes += 1;
        await meanwhile.run?.();
      };
      return file;
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  meanwhile.run = null;
  meanwhile.flushes = 0;
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  dirs.length = 0;
});

const TEXT = '<book><a>x</a></book>';

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'skeudenn-nfo-'));
  dirs.push(dir);
  const comic = path.join(dir, 'a.cbz');
  await writeFile(comic, '12345');
  await writeFile(nfoPathFor(comic), TEXT);
  const entry = {
    path: comic, title: 'Un', series: null, volume: null, releaseDate: null, language: null, credits: [],
    pageCount: 3, fileCount: 4, fileSize: 5, avgPageWidth: 800, avgPageHeight: 1200,
  };
  return { dir, comic, nfo: nfoPathFor(comic), entry };
}

describe('completeNfo while the files change', () => {
  it('does not bring back a .nfo moved away', async () => {
    const { dir, nfo, entry } = await setup();
    meanwhile.run = () => rename(nfo, path.join(dir, 'moved.txt'));
    expect(await completeNfo(entry)).toBe(false);
    expect((await readdir(dir)).sort()).toEqual(['a.cbz', 'moved.txt']);
  });

  it('keeps a change made to the .nfo meanwhile', async () => {
    const { dir, nfo, entry } = await setup();
    meanwhile.run = () => writeFile(nfo, '<book><a>edited by hand</a></book>');
    expect(await completeNfo(entry)).toBe(false);
    expect(await readFile(nfo, 'utf8')).toBe('<book><a>edited by hand</a></book>');
    expect((await readdir(dir)).sort()).toEqual(['a.cbz', 'a.nfo']);
  });

  it('writes nothing once the comic is gone', async () => {
    const { nfo, comic, entry } = await setup();
    meanwhile.run = () => rm(comic);
    expect(await completeNfo(entry)).toBe(false);
    expect(await readFile(nfo, 'utf8')).toBe(TEXT);
  });

  it('flushes a replacement, and a lookup save still creates a missing file', async () => {
    const { nfo, entry } = await setup();
    expect(await completeNfo(entry)).toBe(true);
    expect(meanwhile.flushes).toBe(1);
    await rm(nfo);
    expect(await writeNfo(entry)).toBe(true);
    expect(await readFile(nfo, 'utf8')).toContain('<title>Un</title>');
  });
});
