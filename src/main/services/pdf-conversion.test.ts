import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

  /** The real decoder functions, behind spies, so a test can watch the calls or change them. */
  function setup(overrides: Partial<PdfConversionDecoder> = {}, lock = createLibraryRunLock()) {
    const notify = vi.fn();
    const decoder: PdfConversionDecoder = {
      analyzePdf: vi.fn((pdf, { signal, onProgress }) =>
        analyzePdf(pdf, { signal: signal ?? new AbortController().signal, progress: onProgress ?? (() => undefined) }),
      ),
      convertPdf: vi.fn((pdf, cbz, { signal, onProgress }) =>
        convertPdfToCbz(pdf, cbz, { signal: signal ?? new AbortController().signal, progress: onProgress ?? (() => undefined) }),
      ),
      removeThumbnail: vi.fn(async () => undefined),
      thumbnail: vi.fn(async () => null),
      ...overrides,
    };
    return { converter: createPdfConverter(repo, settings, decoder, notify, lock), decoder, notify, lock };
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

      expect(await converter.convert(id, onProgress)).toEqual({ status: 'ok', pageCount: 3 });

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
      const { converter, decoder } = setup();

      await converter.convert(id);

      expect(decoder.convertPdf).toHaveBeenCalledWith(join(root, 'book.pdf'), join(root, 'book (2).cbz'), expect.anything());
      expect(repo.get(id)!.path).toBe(join(root, 'book (2).cbz'));
      expect(await readFile(join(root, 'book.cbz'), 'utf8')).toBe('someone else');
    });

    it('reports each page written', async () => {
      const { id } = await addBook('book.pdf');
      const onProgress = vi.fn();
      await setup().converter.convert(id, onProgress);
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

    it('stops when the run is cancelled and leaves the book as it was', async () => {
      const { file, id } = await addBook('book.pdf');
      const { converter, notify, lock } = setup();
      const result = await converter.convert(id, (progress) => {
        if (progress.phase === 'importing' && progress.processed === 1) lock.cancel();
      });

      expect(result).toEqual({ status: 'cancelled' });
      expect(repo.get(id)!.path).toBe(file);
      expect(await readdir(root)).toEqual(['book.pdf']);
      expect(notify).not.toHaveBeenCalled();
      expect(lock.tryStart('convert')).not.toBeNull();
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
      const { converter, decoder, lock } = setup();

      expect(await converter.convert(id)).toMatchObject({ status: 'error' });
      settings.set('libraryOrganization', 'always');
      lock.tryStart('organize');
      expect(await converter.convert(id)).toEqual({ status: 'error', message: lock.busyMessage() });
      expect(decoder.convertPdf).not.toHaveBeenCalled();
    });

    describe.for(FOLDER_LINK_KINDS)('with a .deletedBySkeudenn that is a link (%s) to a folder outside', (kind) => {
      it('converts nothing: the book fails and stays a PDF', async ({ skip }) => {
        const outside = await mkdtemp(join(tmpdir(), 'skeudenn-pdf-conversion-outside-'));
        try {
          await linkFolderOrSkip(outside, join(root, DELETED_BY_SKEUDENN_FOLDER), kind, skip);
          const { file, id } = await addBook('Serie/book.pdf');
          const { converter, decoder } = setup();

          expect(await converter.convert(id)).toMatchObject({ status: 'error' });
          expect(decoder.convertPdf).not.toHaveBeenCalled();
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
