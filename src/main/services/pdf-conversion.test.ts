import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { editionGroups } from '../../lib/library-editions';
import { applyLanguage } from '../../shared/i18n';
import { DELETED_BY_SKEUDENN_FOLDER, type ScanProgress } from '../../shared/library';
import { LibraryRepository } from '../db/library-repository';
import { migrate } from '../db/schema';
import { SettingsRepository } from '../db/settings-repository';
import { buildPdf, realJpeg, scanPage, type TestPage } from '../test-pdf';
import { FOLDER_LINK_KINDS, linkFolderOrSkip } from '../test-links';
import { CbzArchive } from './cbz-archive';
import * as cloudFiles from './cloud-files';
import { createLibraryRunLock } from './library-organization';
import { unorganizedIds } from './library-organizer';
import type { PdfJobs } from '../pdf/pdf-runner';
import { createPdfConverter, type PdfConversionDecoder } from './pdf-conversion';
import { analyzePdf, convertPdfToCbz } from './pdf-converter';

vi.mock('./cloud-files', () => ({ isOnlineOnly: vi.fn(async () => false) }));

beforeAll(() => applyLanguage('fr'));

const jpegs = [realJpeg(60, 90, 1), realJpeg(60, 90, 2), realJpeg(60, 90, 3)];
const scanPages = (): TestPage[] => jpegs.map((data): TestPage => ({ ...scanPage(), images: [{ data, width: 60, height: 90 }] }));

describe('createPdfConverter', () => {
  let root: string;
  let db: DatabaseSync;
  let repo: LibraryRepository;
  let settings: SettingsRepository;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-conversion-'));
    db = new DatabaseSync(':memory:');
    migrate(db);
    repo = new LibraryRepository(db);
    settings = new SettingsRepository(db);
    settings.set('libraryOrganization', 'always');
    settings.set('libraryOrganizationFolder', root);
    vi.mocked(cloudFiles.isOnlineOnly).mockResolvedValue(false);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** The real PDF functions (run in-process here, the isolated process being tested in `src/main/pdf`), behind spies, so a test can watch the calls or change them. */
  function setup(overrides: Partial<PdfConversionDecoder & PdfJobs> = {}, lock = createLibraryRunLock()) {
    const notify = vi.fn();
    const { analyzePdf: analyze, convertPdf: convert, ...others } = overrides;
    const jobs: PdfJobs = {
      analyzePdf: vi.fn(
        analyze ?? ((pdf, { signal, onProgress } = {}) =>
          analyzePdf(pdf, { signal: signal ?? new AbortController().signal, progress: onProgress ?? (() => undefined) })),
      ),
      convertPdf: vi.fn(
        convert ?? ((pdf, cbz, { signal, onProgress } = {}) =>
          convertPdfToCbz(pdf, cbz, { signal: signal ?? new AbortController().signal, progress: onProgress ?? (() => undefined) })),
      ),
    };
    const decoder: PdfConversionDecoder = {
      removeThumbnail: vi.fn(async () => undefined),
      thumbnail: vi.fn(async () => null),
      ...others,
    };
    return { converter: createPdfConverter(repo, settings, decoder, jobs, notify, lock), decoder, jobs, notify, lock };
  }

  async function addBook(relative: string, pages: TestPage[] = scanPages()): Promise<{ file: string; id: string }> {
    const file = join(root, relative);
    await mkdir(join(file, '..'), { recursive: true });
    const content = await buildPdf(pages);
    await writeFile(file, content);
    repo.register(file, 'book', pages.length, pages.length, content.length);
    return { file, id: repo.idOfPath(file)! };
  }

  describe('status', () => {
    it('says a PDF of the organized folder can be converted', async () => {
      const { id } = await addBook('Serie/book.pdf');
      expect(await setup().converter.status(id)).toEqual({ status: 'ok' });
    });

    it('says why a book can not be', async () => {
      const { id } = await addBook('Serie/book.pdf');
      const cbz = join(root, 'other.cbz');
      await writeFile(cbz, 'x');
      repo.register(cbz, 'cbz', 1, 1, 1);
      const outside = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-outside-'));
      try {
        const loose = join(outside, 'loose.pdf');
        await writeFile(loose, 'x');
        repo.register(loose, 'loose', 1, 1, 1);
        const { converter } = setup();

        expect(await converter.status('unknown')).toEqual({ status: 'unavailable', reason: 'fileMissing' });
        expect(await converter.status(repo.idOfPath(cbz)!)).toEqual({ status: 'unavailable', reason: 'notPdf' });
        expect(await converter.status(repo.idOfPath(loose)!)).toEqual({ status: 'unavailable', reason: 'outsideOrganizedFolder' });

        await rm(join(root, 'Serie', 'book.pdf'));
        expect(await converter.status(id)).toEqual({ status: 'unavailable', reason: 'fileMissing' });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('says so when the organization is off, its folder unreachable or the file only stored online', async () => {
      const { id } = await addBook('book.pdf');
      const { converter } = setup();

      vi.mocked(cloudFiles.isOnlineOnly).mockResolvedValue(true);
      expect(await converter.status(id)).toEqual({ status: 'unavailable', reason: 'cloudPlaceholder' });
      vi.mocked(cloudFiles.isOnlineOnly).mockResolvedValue(false);

      settings.set('libraryOrganizationFolder', join(root, 'gone'));
      expect(await converter.status(id)).toEqual({ status: 'unavailable', reason: 'folderUnreachable' });

      settings.set('libraryOrganization', 'off');
      expect(await converter.status(id)).toEqual({ status: 'unavailable', reason: 'organizationOff' });
    });
  });

  describe('analyze', () => {
    it('says a pure scan is convertible, reporting each page, and writes nothing', async () => {
      const { file, id } = await addBook('book.pdf');
      const { converter, lock } = setup();
      const onProgress = vi.fn();

      expect(await converter.analyze(id, onProgress)).toEqual({ status: 'convertible', pageCount: 3 });

      const pages = onProgress.mock.calls.map(([progress]) => progress as ScanProgress);
      expect(pages.at(-1)).toMatchObject({ phase: 'done' });
      expect(pages.filter((progress) => progress.phase === 'importing').map((progress) => [progress.processed, progress.total])).toEqual([
        [1, 3],
        [2, 3],
        [3, 3],
      ]);
      expect(pages[0]!.currentFile).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(lock.tryStart('convert')).not.toBeNull();
    });

    it('says how many pages are not scans', async () => {
      const { id } = await addBook('book.pdf', [...scanPages(), { content: 'BT (x) Tj ET' }]);
      expect(await setup().converter.analyze(id)).toEqual({ status: 'unsupported', pageCount: 4, unsupportedPages: 1, unsupportedAtLeast: false, oversized: false });
    });

    it('stops when the run is cancelled, releasing the lock', async () => {
      const { id } = await addBook('book.pdf');
      const { converter, lock } = setup();
      const result = await converter.analyze(id, (progress) => {
        if (progress.phase === 'importing') lock.cancel();
      });
      expect(result).toEqual({ status: 'cancelled' });
      expect(lock.tryStart('convert')).not.toBeNull();
    });

    it('reports a PDF it can not read, and a book it can not convert', async () => {
      const file = join(root, 'broken.pdf');
      await writeFile(file, 'not a pdf');
      repo.register(file, 'broken', 1, 1, 9);
      const { converter } = setup();

      expect(await converter.analyze(repo.idOfPath(file)!)).toEqual({ status: 'error', message: 'Ce PDF n’a pas pu être lu.' });
      expect(await converter.analyze('unknown')).toMatchObject({ status: 'error', message: expect.stringContaining('introuvable') });
    });

    it('refuses a PDF whose pages are not as many as the library recorded, so that no page is lost', async () => {
      const file = join(root, 'book.pdf');
      await writeFile(file, await buildPdf(scanPages()));
      repo.register(file, 'book', 5, 5, 1);
      const { converter } = setup();
      expect(await converter.analyze(repo.idOfPath(file)!)).toEqual({
        status: 'error',
        message: expect.stringContaining('compte 3 pages alors que la bibliothèque en connaît 5'),
      });
    });

    it('compares nothing when the library does not know the page count', async () => {
      const file = join(root, 'book.pdf');
      await writeFile(file, await buildPdf(scanPages()));
      repo.register(file, 'book', 0, 0, 1);
      expect(await setup().converter.analyze(repo.idOfPath(file)!)).toEqual({ status: 'convertible', pageCount: 3 });
    });

    it('is refused while another run holds the lock', async () => {
      const { id } = await addBook('book.pdf');
      const { converter, lock } = setup();
      lock.tryStart('resync');
      expect(await converter.analyze(id)).toEqual({ status: 'error', message: lock.busyMessage() });
      lock.end();
      expect((await converter.analyze(id)).status).toBe('convertible');
    });
  });

  describe('convert', () => {
    it('writes the CBZ, keeps the entry and parks the PDF', async () => {
      const { file, id } = await addBook('Serie/book.pdf');
      const { converter, decoder, notify, lock } = setup();
      const onProgress = vi.fn();

      expect(await converter.convert(id, false, onProgress)).toEqual({ status: 'ok', pageCount: 3 });

      const cbz = join(root, 'Serie', 'book.cbz');
      expect(repo.get(id)).toMatchObject({ id, path: cbz, fileCount: 3 });
      expect(repo.get(id)!.fileSize).toBeGreaterThan(0);
      expect(await readdir(join(root, 'Serie'))).toEqual(['book.cbz']);
      expect(await readdir(join(root, DELETED_BY_SKEUDENN_FOLDER))).toEqual(['book.pdf']);
      expect(notify).toHaveBeenCalledWith({ scope: 'library' });
      expect(decoder.removeThumbnail).toHaveBeenCalledWith(file);
      expect(decoder.thumbnail).toHaveBeenCalledWith(cbz);
      expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'done' }));
      expect(lock.tryStart('convert')).not.toBeNull();

      // The pages are the JPEGs of the PDF, byte for byte.
      const archive = await CbzArchive.open(cbz);
      for (const [index, jpeg] of jpegs.entries()) {
        expect(Buffer.from((await archive.readPage(index)).data).equals(Buffer.from(jpeg))).toBe(true);
      }
      await archive.close();
    });

    it('keeps what every user recorded about the book', async () => {
      const { id } = await addBook('book.pdf');
      repo.updateRating(id, 4);
      repo.updateTags(id, ['Lu']);
      repo.updateProgress(id, 2);
      const other = new LibraryRepository(db, () => 'someone-else');
      other.updateRating(id, 2);
      other.updateProgress(id, 1);

      await setup().converter.convert(id);

      expect(repo.get(id)).toMatchObject({ rating: 4, tags: ['Lu'], currentPage: 2 });
      expect(other.get(id)).toMatchObject({ rating: 2, currentPage: 1 });
    });

    it('moves the cover and the .nfo that sit beside the PDF', async () => {
      const { id } = await addBook('book.pdf');
      await writeFile(join(root, 'book.cover.webp'), 'cover');
      await writeFile(join(root, 'book.nfo'), 'nfo');

      await setup().converter.convert(id);

      expect((await readdir(root)).sort()).toEqual([DELETED_BY_SKEUDENN_FOLDER, 'book.cbz', 'book.cover.webp', 'book.nfo'].sort());
      expect(await readFile(join(root, 'book.cover.webp'), 'utf8')).toBe('cover');
    });

    it('picks another name when the CBZ already exists', async () => {
      const { id } = await addBook('book.pdf');
      await writeFile(join(root, 'book.cbz'), 'someone else');
      const { converter, jobs } = setup();

      await converter.convert(id);

      expect(jobs.convertPdf).toHaveBeenCalledWith(join(root, 'book.pdf'), join(root, 'book (2).cbz'), expect.anything());
      expect(repo.get(id)!.path).toBe(join(root, 'book (2).cbz'));
      expect(await readFile(join(root, 'book.cbz'), 'utf8')).toBe('someone else');
    });

    it('reports each page written', async () => {
      const { id } = await addBook('book.pdf');
      const onProgress = vi.fn();
      await setup().converter.convert(id, false, onProgress);
      const importing = onProgress.mock.calls.map(([p]) => p as ScanProgress).filter((p) => p.phase === 'importing');
      expect(importing.map((p) => [p.processed, p.total])).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    });

    it('leaves the book as it was, deleting the CBZ, when the library knows another page count', async () => {
      const file = join(root, 'book.pdf');
      await writeFile(file, await buildPdf(scanPages()));
      repo.register(file, 'book', 5, 5, 1);
      const id = repo.idOfPath(file)!;
      const { converter, notify } = setup();

      expect(await converter.convert(id)).toMatchObject({ status: 'error', message: expect.stringContaining('connaît 5') });
      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(notify).not.toHaveBeenCalled();
    });

    it('says where the PDF is when it can not be put back', async () => {
      const { file, id } = await addBook('Serie/book.pdf');
      // The database refuses the new path while something else has taken the PDF's own name, so it can't go back.
      vi.spyOn(repo, 'updatePath').mockImplementation(() => {
        writeFileSync(file, 'someone else');
        return false;
      });
      const { converter } = setup();

      const result = await converter.convert(id);
      const parked = join(root, DELETED_BY_SKEUDENN_FOLDER, 'book.pdf');
      expect(result).toEqual({ status: 'error', message: expect.stringContaining(`il se trouve maintenant dans ${parked}`) });
      expect(await readdir(join(root, DELETED_BY_SKEUDENN_FOLDER))).toEqual(['book.pdf']);
      expect(await readFile(file, 'utf8')).toBe('someone else');
    });

    it('forgets the page size measured on the PDF, the CBZ having the size of its images', async () => {
      const { id } = await addBook('book.pdf');
      repo.updateImageStats(id, 1700, 2200);
      const { converter } = setup();

      await converter.convert(id);

      expect(repo.get(id)).toMatchObject({ avgPageWidth: null, avgPageHeight: null });
    });

    it('stops when the run is cancelled and leaves the book as it was', async () => {
      const { file, id } = await addBook('book.pdf');
      const { converter, notify, lock } = setup();
      const result = await converter.convert(id, false, (progress) => {
        if (progress.phase === 'importing' && progress.processed === 1) lock.cancel();
      });

      expect(result).toEqual({ status: 'cancelled' });
      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(notify).not.toHaveBeenCalled();
      expect(lock.tryStart('convert')).not.toBeNull();
    });

    // The PDF process is killed where it stands on a stop: it may have left its temporary file, or a CBZ it had just published.
    it.each([
      ['its temporary file', (cbz: string) => `${cbz}.converting.tmp`],
      ['a CBZ it had just published', (cbz: string) => cbz],
    ])('removes %s when the process is killed', async (_name, leftover) => {
      const { file, id } = await addBook('book.pdf');
      const { converter, notify } = setup({
        convertPdf: async (_pdf, cbz) => {
          await writeFile(leftover(cbz), 'half');
          return { status: 'cancelled' };
        },
      });

      expect(await converter.convert(id)).toEqual({ status: 'cancelled' });
      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(notify).not.toHaveBeenCalled();
    });

    it('leaves the book as it was when the PDF turns out not to be a pure scan', async () => {
      const { file, id } = await addBook('book.pdf', [...scanPages(), { content: '0 0 5 5 re f' }]);
      const { converter, notify } = setup();

      expect(await converter.convert(id)).toEqual({
        status: 'error',
        message: 'Skeudenn ne gère pas encore ce type de conversion de PDF.',
      });
      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(notify).not.toHaveBeenCalled();
    });

    it('leaves the book as it was when the conversion fails', async () => {
      const { file, id } = await addBook('book.pdf');
      const { converter, notify } = setup({
        convertPdf: async (_pdf, cbz) => {
          await writeFile(`${cbz}.converting.tmp`, 'half');
          throw new Error('disque plein');
        },
      });

      expect(await converter.convert(id)).toMatchObject({ status: 'error', message: expect.stringContaining('disque plein') });
      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(notify).not.toHaveBeenCalled();
    });

    // The PDF is already parked when the entry is pointed at the CBZ: a database that refuses or throws must not lose it.
    it.each([
      ['refuses the new path', () => false],
      [
        'throws while writing the new path',
        () => {
          throw new Error('database is locked');
        },
      ],
    ])('puts the PDF back and deletes the CBZ when the database %s', async (_label, updatePath) => {
      const { file, id } = await addBook('Serie/book.pdf');
      vi.spyOn(repo, 'updatePath').mockImplementation(updatePath);
      const { converter, notify } = setup();

      expect(await converter.convert(id)).toMatchObject({ status: 'error' });

      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(join(root, 'Serie'))).toEqual(['book.pdf']);
      expect(await readdir(join(root, DELETED_BY_SKEUDENN_FOLDER)).catch(() => [])).toEqual([]);
      expect(notify).not.toHaveBeenCalled();
    });

    // `updateFileStats()` runs once the entry names the CBZ: that file is the book then, and the PDF stays parked.
    it('keeps the CBZ when only the sizes can not be written', async () => {
      const { id } = await addBook('book.pdf');
      vi.spyOn(repo, 'updateFileStats').mockImplementation(() => {
        throw new Error('database is locked');
      });
      const { converter, notify } = setup();

      expect(await converter.convert(id)).toEqual({ status: 'ok', pageCount: 3 });
      expect(repo.get(id)!.path).toBe(join(root, 'book.cbz'));
      expect(await readdir(join(root, DELETED_BY_SKEUDENN_FOLDER))).toEqual(['book.pdf']);
      expect(notify).toHaveBeenCalledWith({ scope: 'library' });
    });

    it('refuses a book that can not be converted, and while another run holds the lock', async () => {
      const { id } = await addBook('book.pdf');
      settings.set('libraryOrganization', 'off');
      const { converter, jobs, lock } = setup();

      expect(await converter.convert(id)).toMatchObject({ status: 'error' });
      settings.set('libraryOrganization', 'always');
      lock.tryStart('organize');
      expect(await converter.convert(id)).toEqual({ status: 'error', message: lock.busyMessage() });
      expect(jobs.convertPdf).not.toHaveBeenCalled();
    });

    describe('keeping the PDF', () => {
      /** The entry of the CBZ written from the PDF, found by its path. */
      const cbzEntry = (cbz: string) => repo.get(repo.idOfPath(cbz)!)!;

      it('leaves the PDF and its entry as they are and adds the CBZ as a new entry with a copy of the details', async () => {
        const { id } = await addBook('Serie/book.pdf');
        repo.updateMetadata(id, {
          title: 'Tome un',
          series: 'Serie',
          volume: '1',
          releaseDate: '2003',
          language: 'fr',
          credits: [{ firstName: 'Jean', lastName: 'Van Hamme', role: 'writer' }],
        });
        const before = repo.get(id)!;
        const { converter, decoder, notify, lock } = setup();
        const onProgress = vi.fn();

        expect(await converter.convert(id, true, onProgress)).toEqual({ status: 'ok', pageCount: 3 });

        const cbz = join(root, 'Serie', 'book.cbz');
        // Both files are where they were written: nothing is parked, no trash folder is made.
        expect((await readdir(join(root, 'Serie'))).sort()).toEqual(['book.cbz', 'book.pdf']);
        expect(await readdir(root)).toEqual(['Serie']);
        expect(repo.get(id)).toEqual(before);
        expect(repo.list()).toHaveLength(2);
        const added = cbzEntry(cbz);
        expect(added.id).not.toBe(id);
        expect(added).toMatchObject({
          path: cbz,
          title: 'Tome un',
          titleLocked: true,
          series: 'Serie',
          volume: '1',
          releaseDate: '2003',
          language: 'fr',
          pageCount: 3,
          fileCount: 3,
        });
        expect(added.fileSize).toBeGreaterThan(0);
        expect(added.credits.map((credit) => credit.lastName)).toEqual(['Van Hamme']);
        // The new entry is announced; the PDF's thumbnail is left alone and the CBZ's made.
        expect(notify).toHaveBeenCalledWith({ scope: 'library', upserted: [added] });
        expect(decoder.removeThumbnail).not.toHaveBeenCalled();
        expect(decoder.thumbnail).toHaveBeenCalledWith(cbz);
        expect(onProgress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'done' }));
        expect(lock.tryStart('convert')).not.toBeNull();
        // A later walk finds the path known.
        expect(repo.hasPath(cbz)).toBe(true);
        expect(repo.register(cbz, 'book', 3, 3, 1)).toBe('existing');

        const archive = await CbzArchive.open(cbz);
        for (const [index, jpeg] of jpegs.entries()) {
          expect(Buffer.from((await archive.readPage(index)).data).equals(Buffer.from(jpeg))).toBe(true);
        }
        await archive.close();
      });

      it('copies what every user recorded, and none of the reading lists', async () => {
        const { id } = await addBook('book.pdf');
        repo.updateRating(id, 4);
        repo.updateTags(id, ['Lu']);
        repo.updateProgress(id, 2);
        const other = new LibraryRepository(db, () => 'someone-else');
        other.updateRating(id, 2);
        other.updateProgress(id, 1);
        db.exec(`INSERT INTO reading_lists (id, name, created_at) VALUES ('l', 'L', 'x');
                 INSERT INTO reading_list_items (list_id, library_id, position) VALUES ('l', '${id}', 0);`);

        await setup().converter.convert(id, true);

        const added = repo.idOfPath(join(root, 'book.cbz'))!;
        expect(repo.get(added)).toMatchObject({ rating: 4, tags: ['Lu'], currentPage: 2 });
        expect(other.get(added)).toMatchObject({ rating: 2, currentPage: 1 });
        expect(repo.get(id)).toMatchObject({ rating: 4, tags: ['Lu'], currentPage: 2 });
        expect(db.prepare('SELECT library_id FROM reading_list_items').all()).toEqual([{ library_id: id }]);
      });

      it('copies the cover and the .nfo beside the CBZ, keeping the PDF’s, and never over a file already there', async () => {
        const { id } = await addBook('book.pdf');
        await writeFile(join(root, 'book.cover.webp'), 'cover');
        await writeFile(join(root, 'book.nfo'), 'nfo');

        await setup().converter.convert(id, true);

        expect((await readdir(root)).sort()).toEqual(['book.cbz', 'book.cover.webp', 'book.nfo', 'book.pdf']);
        expect(await readFile(join(root, 'book.cover.webp'), 'utf8')).toBe('cover');

        // Both files share the stem, hence the sidecars: nothing to copy. A second conversion names the CBZ `book (2).cbz`; a stale `book (2).nfo` there is not replaced.
        await writeFile(join(root, 'book (2).nfo'), 'old');
        await setup().converter.convert(id, true);
        expect(await readFile(join(root, 'book (2).nfo'), 'utf8')).toBe('old');
        expect(await readFile(join(root, 'book (2).cover.webp'), 'utf8')).toBe('cover');
        expect(repo.get(id)!.path).toBe(join(root, 'book.pdf'));
      });

      it('has no sidecar to copy and still succeeds', async () => {
        const { id } = await addBook('book.pdf');
        expect(await setup().converter.convert(id, true)).toEqual({ status: 'ok', pageCount: 3 });
        expect((await readdir(root)).sort()).toEqual(['book.cbz', 'book.pdf']);
      });

      it('does not need the trash folder: a .deletedBySkeudenn that can not be used does not matter', async () => {
        await writeFile(join(root, DELETED_BY_SKEUDENN_FOLDER), 'a file, not a folder');
        const { id } = await addBook('book.pdf');
        expect(await setup().converter.convert(id, true)).toEqual({ status: 'ok', pageCount: 3 });
      });

      it('keeps the new entry when only the thumbnail can not be made', async () => {
        const { id } = await addBook('book.pdf');
        const { converter, notify } = setup({ thumbnail: async () => Promise.reject(new Error('no image')) });
        expect(await converter.convert(id, true)).toEqual({ status: 'ok', pageCount: 3 });
        expect(repo.hasPath(join(root, 'book.cbz'))).toBe(true);
        expect(notify).toHaveBeenCalled();
      });

      it.each([
        ['refuses the new entry', () => null],
        [
          'throws while writing the new entry',
          () => {
            throw new Error('database is locked');
          },
        ],
      ])('deletes the CBZ and leaves everything as it was when the database %s', async (_label, addFormatOf) => {
        const { id } = await addBook('Serie/book.pdf');
        await writeFile(join(root, 'Serie', 'book.cover.webp'), 'cover');
        const before = repo.get(id)!;
        vi.spyOn(repo, 'addFormatOf').mockImplementation(addFormatOf);
        const { converter, notify } = setup();

        expect(await converter.convert(id, true)).toMatchObject({ status: 'error' });

        expect((await readdir(join(root, 'Serie'))).sort()).toEqual(['book.cover.webp', 'book.pdf']);
        expect(repo.get(id)).toEqual(before);
        expect(repo.list()).toHaveLength(1);
        expect(repo.hasPath(join(root, 'Serie', 'book.cbz'))).toBe(false);
        expect(notify).not.toHaveBeenCalled();
      });

      it('leaves no new entry and no partial copy of a user’s data when a row can not be written', async () => {
        const { id } = await addBook('book.pdf');
        repo.updateRating(id, 3);
        new LibraryRepository(db, () => 'second').updateRating(id, 5);
        db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON user_books WHEN NEW.user_id = 'second'
                 BEGIN SELECT RAISE(ABORT, 'refused'); END`);
        const { converter, notify } = setup();

        expect(await converter.convert(id, true)).toMatchObject({ status: 'error', message: expect.stringContaining('refused') });

        expect(await readdir(root)).toEqual(['book.pdf']);
        expect(repo.list()).toHaveLength(1);
        expect(db.prepare('SELECT COUNT(*) AS n FROM user_books').get()).toEqual({ n: 2 });
        expect(notify).not.toHaveBeenCalled();
      });

      it('stops when the run is cancelled, leaving nothing behind', async () => {
        const { id } = await addBook('book.pdf');
        const before = repo.get(id)!;
        const { converter, notify, lock } = setup();

        const result = await converter.convert(id, true, (progress) => {
          if (progress.phase === 'importing' && progress.processed === 1) lock.cancel();
        });

        expect(result).toEqual({ status: 'cancelled' });
        expect(await readdir(root)).toEqual(['book.pdf']);
        expect(repo.get(id)).toEqual(before);
        expect(repo.list()).toHaveLength(1);
        expect(notify).not.toHaveBeenCalled();
        expect(lock.tryStart('convert')).not.toBeNull();
      });

      it('leaves nothing behind when the conversion fails or the PDF has another page count', async () => {
        const file = join(root, 'book.pdf');
        await writeFile(file, await buildPdf(scanPages()));
        repo.register(file, 'book', 5, 5, 1);
        expect(await setup().converter.convert(repo.idOfPath(file)!, true)).toMatchObject({
          status: 'error',
          message: expect.stringContaining('connaît 5'),
        });
        expect(await readdir(root)).toEqual(['book.pdf']);

        const { converter } = setup({
          convertPdf: async (_pdf, cbz) => {
            await writeFile(`${cbz}.converting.tmp`, 'half');
            throw new Error('disque plein');
          },
        });
        expect(await converter.convert(repo.idOfPath(file)!, true)).toMatchObject({
          status: 'error',
          message: expect.stringContaining('disque plein'),
        });
        expect(await readdir(root)).toEqual(['book.pdf']);
        expect(repo.list()).toHaveLength(1);
      });

      it('is refused for a book that can not be converted, and while another run holds the lock', async () => {
        const { id } = await addBook('book.pdf');
        const { converter, jobs, lock } = setup();
        lock.tryStart('organize');
        expect(await converter.convert(id, true)).toEqual({ status: 'error', message: lock.busyMessage() });
        lock.end();
        settings.set('libraryOrganization', 'off');
        expect(await converter.convert(id, true)).toMatchObject({ status: 'error' });
        expect(jobs.convertPdf).not.toHaveBeenCalled();
        expect(repo.list()).toHaveLength(1);
      });

      // Documents what "Organiser toute la bibliothèque…" does with the new entry (reported in ADR 0034).
      it('lays the new entry out like any other: in place with a tree of levels, in a folder of its own with the default layout', async () => {
        const { id } = await addBook('x.pdf');
        // The PDF as the default layout files it: `<name> (<id>)/<name>.pdf`.
        const folder = join(root, `book (${id})`);
        await mkdir(folder);
        await rename(join(root, 'x.pdf'), join(folder, 'book.pdf'));
        repo.updatePath(id, join(folder, 'book.pdf'));
        await setup().converter.convert(id, true);
        const cbzId = repo.idOfPath(join(folder, 'book.cbz'))!;

        expect(unorganizedIds(repo, { root, structure: [], fileName: '' })).toEqual([cbzId]);
        // With a tree the folder holds both files: the CBZ is where the organization would put it.
        const flat = await addBook('Serie/flat.pdf');
        repo.updateMetadata(flat.id, { series: 'Serie', title: 'flat' });
        await setup().converter.convert(flat.id, true);
        expect(unorganizedIds(repo, { root, structure: ['series'], fileName: '' })).not.toContain(repo.idOfPath(join(root, 'Serie', 'flat.cbz')));
      });

      it('makes the two files one book with two formats for the library page, with or without a series and volume', async () => {
        const documented = await addBook('Serie/tome.pdf');
        repo.updateMetadata(documented.id, { series: 'Serie', volume: '2' });
        const bare = await addBook('Alone/alone.pdf');
        const { converter } = setup();
        await converter.convert(documented.id, true);
        await converter.convert(bare.id, true);

        const groups = editionGroups(repo.list());
        for (const [pdf, cbz] of [
          [documented.id, join(root, 'Serie', 'tome.cbz')],
          [bare.id, join(root, 'Alone', 'alone.cbz')],
        ] as const) {
          const editions = groups.get(pdf)!;
          expect(editions.map((entry) => entry.path).sort()).toEqual([cbz, repo.get(pdf)!.path].sort());
          expect(groups.get(repo.idOfPath(cbz)!)).toBe(editions);
        }
      });
    });

    describe.for(FOLDER_LINK_KINDS)('with a subfolder of the organized folder that is a link (%s) to a folder outside', (kind) => {
      it('says the book is outside the organized folder and converts nothing', async ({ skip }) => {
        const outside = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-conversion-linked-'));
        try {
          await linkFolderOrSkip(outside, join(root, 'Serie'), kind, skip);
          // The book is where the library says (`Serie/book.pdf`, inside the organized folder in name) but in fact beyond it.
          const file = join(root, 'Serie', 'book.pdf');
          const content = await buildPdf(scanPages());
          await writeFile(file, content);
          repo.register(file, 'book', 3, 3, content.length);
          const id = repo.idOfPath(file)!;
          const { converter, jobs } = setup();

          expect(await converter.status(id)).toEqual({ status: 'unavailable', reason: 'outsideOrganizedFolder' });
          expect(await converter.convert(id)).toMatchObject({ status: 'error' });
          expect(await converter.analyze(id)).toMatchObject({ status: 'error' });
          expect(jobs.convertPdf).not.toHaveBeenCalled();
          expect(jobs.analyzePdf).not.toHaveBeenCalled();
          expect(await readdir(outside)).toEqual(['book.pdf']);
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      });
    });

    describe.for(FOLDER_LINK_KINDS)('with a .deletedBySkeudenn that is a link (%s) to a folder outside', (kind) => {
      it('converts nothing: the book fails and stays a PDF', async ({ skip }) => {
        const outside = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-conversion-outside-'));
        try {
          await linkFolderOrSkip(outside, join(root, DELETED_BY_SKEUDENN_FOLDER), kind, skip);
          const { file, id } = await addBook('Serie/book.pdf');
          const { converter, jobs } = setup();

          expect(await converter.convert(id)).toMatchObject({ status: 'error' });
          expect(jobs.convertPdf).not.toHaveBeenCalled();
          expect(repo.get(id)!.path).toBe(file);
          expect(await readdir(join(root, 'Serie'))).toEqual(['book.pdf']);
          expect(await readdir(outside)).toEqual([]);
        } finally {
          await rm(outside, { recursive: true, force: true });
        }
      });
    });
  });
});
