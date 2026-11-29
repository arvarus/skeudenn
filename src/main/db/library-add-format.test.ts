import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';

import { editionGroups } from '../../lib/library-editions';
import { LibraryRepository } from './library-repository';
import { PathRoots } from './path-roots';
import { ReadingListRepository } from './reading-list-repository';
import { migrate } from './schema';

// `addFormatOf()`: the CBZ written from a book's PDF becomes a second entry of the same book (ADR 0034).
let current = 'alice';
const as = (id: string) => {
  current = id;
};

let db: DatabaseSync;
let library: LibraryRepository;

beforeEach(() => {
  current = 'alice';
  db = new DatabaseSync(':memory:');
  migrate(db);
  library = new LibraryRepository(db, () => current);
});

/** A documented PDF entry that alice and bob each read their own way; returns its id. */
function pdfBook(): string {
  const pdf = library.touch('/lib/Serie/Tome 1.pdf', 'Tome 1', 30, 30, 5_000);
  library.updateMetadata(pdf.id, {
    title: 'Tome un',
    series: 'Serie',
    volume: '1',
    releaseDate: '2003-05',
    language: 'fr',
    credits: [
      { firstName: 'Jean', lastName: 'Van Hamme', role: 'writer' },
      { firstName: 'Ann', lastName: 'Artist', role: 'artist' },
    ],
  });
  library.updateProgress(pdf.id, 12);
  library.updateRating(pdf.id, 4);
  library.updateTags(pdf.id, ['À lire', 'x']);
  as('bob');
  library.updateProgress(pdf.id, 29);
  library.updateRating(pdf.id, 2);
  library.updateTags(pdf.id, ['Lu']);
  as('alice');
  return pdf.id;
}

const stats = { pageCount: 30, fileCount: 30, fileSize: 4_000 };
const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('LibraryRepository.addFormatOf', () => {
  it('adds a new entry with the details, the credits and the lock of the source', () => {
    const sourceId = pdfBook();
    const added = library.addFormatOf(sourceId, '/lib/Serie/Tome 1.cbz', { pageCount: 30, fileCount: 31, fileSize: 4_000 });

    expect(added).not.toBeNull();
    expect(added!.id).not.toBe(sourceId);
    expect(added).toMatchObject({
      path: '/lib/Serie/Tome 1.cbz',
      title: 'Tome un',
      titleLocked: true,
      series: 'Serie',
      volume: '1',
      releaseDate: '2003-05',
      language: 'fr',
      pageCount: 30,
      fileCount: 31,
      fileSize: 4_000,
      avgPageWidth: null,
      avgPageHeight: null,
    });
    expect(added!.credits.map(({ firstName, lastName, role }) => [firstName, lastName, role])).toEqual([
      ['Jean', 'Van Hamme', 'writer'],
      ['Ann', 'Artist', 'artist'],
    ]);
    // The people are the same rows, not copies.
    expect(added!.credits.map((credit) => credit.personId)).toEqual(library.get(sourceId)!.credits.map((credit) => credit.personId));
    expect(library.list()).toHaveLength(2);
  });

  it('copies the personal data of every user and leaves the source as it was', () => {
    const sourceId = pdfBook();
    const before = library.get(sourceId)!;
    const added = library.addFormatOf(sourceId, '/lib/Serie/Tome 1.cbz', stats)!;

    expect(added).toMatchObject({ currentPage: 12, rating: 4, tags: ['À lire', 'x'] });
    as('bob');
    expect(library.get(added.id)).toMatchObject({ currentPage: 29, rating: 2, tags: ['Lu'] });

    const rows = (id: string) =>
      (db.prepare('SELECT * FROM user_books WHERE library_id = ? ORDER BY user_id').all(id) as Record<string, unknown>[]).map((row) => ({
        ...row,
        library_id: 'same',
      }));
    expect(rows(added.id)).toHaveLength(2);
    expect(rows(added.id)).toEqual(rows(sourceId));
    const finished = (user: string) =>
      (db.prepare('SELECT finished_at FROM user_books WHERE user_id = ? AND library_id = ?').get(user, added.id) as { finished_at: string | null }).finished_at;
    // Bob reached the last page, alice did not.
    expect(finished('bob')).not.toBeNull();
    expect(finished('alice')).toBeNull();

    as('alice');
    expect(library.get(sourceId)).toEqual(before);
  });

  it('keeps each user’s page inside the new page count', () => {
    const sourceId = pdfBook();
    const added = library.addFormatOf(sourceId, '/lib/Serie/Tome 1.cbz', { pageCount: 10, fileCount: 10, fileSize: 1 })!;
    as('bob');
    expect(library.get(added.id)!.currentPage).toBe(9);
  });

  it('puts the book in no reading list', () => {
    const sourceId = pdfBook();
    const lists = new ReadingListRepository(db, () => current);
    const created = lists.create('Mine');
    if (created.status !== 'ok') throw new Error('create failed');
    lists.addEntry(created.list.id, sourceId);

    const added = library.addFormatOf(sourceId, '/lib/Serie/Tome 1.cbz', stats)!;

    expect(db.prepare('SELECT library_id FROM reading_list_items').all()).toEqual([{ library_id: sourceId }]);
    expect(lists.get(created.list.id)!.entryIds).toEqual([sourceId]);
    expect(lists.get(created.list.id)!.entryIds).not.toContain(added.id);
  });

  it('copies nothing a user never had: an untouched source gives a plain entry', () => {
    const source = library.touch('/lib/a.pdf', 'A', 10, 10, 100);
    const added = library.addFormatOf(source.id, '/lib/a.cbz', { pageCount: 10, fileCount: 10, fileSize: 100 })!;
    expect(db.prepare('SELECT COUNT(*) AS n FROM user_books WHERE library_id = ?').get(added.id)).toEqual({ n: 1 });
    expect(added).toMatchObject({ currentPage: 0, rating: 0, tags: [], titleLocked: false });
  });

  it('writes nothing for an unknown source or a path another entry has', () => {
    const sourceId = pdfBook();
    library.touch('/lib/taken.cbz', 'Taken', 5, 5, 5);
    const before = [count('library'), count('credits'), count('user_books')];

    expect(library.addFormatOf('unknown', '/lib/x.cbz', stats)).toBeNull();
    expect(library.addFormatOf(sourceId, '/lib/taken.cbz', stats)).toBeNull();
    // The source's own path counts too: a file has one entry.
    expect(library.addFormatOf(sourceId, '/lib/Serie/Tome 1.pdf', stats)).toBeNull();

    expect([count('library'), count('credits'), count('user_books')]).toEqual(before);
  });

  it('is all or nothing: a failing copy of a user’s row leaves no entry, no credits, no partial rows', () => {
    const sourceId = pdfBook();
    const before = [count('library'), count('credits'), count('user_books')];
    // The row of the second user can't be written.
    db.exec(`CREATE TRIGGER refuse BEFORE INSERT ON user_books WHEN NEW.user_id = 'bob'
             BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    expect(() => library.addFormatOf(sourceId, '/lib/Serie/Tome 1.cbz', stats)).toThrow(/refused/);

    expect([count('library'), count('credits'), count('user_books')]).toEqual(before);
    expect(library.hasPath('/lib/Serie/Tome 1.cbz')).toBe(false);
    expect(db.isTransaction).toBe(false);
  });

  it('stores the new path relative to its library folder, like any other', () => {
    const lib = path.resolve('/data/lib');
    const roots = new PathRoots();
    roots.set('r1', lib);
    const repo = new LibraryRepository(db, () => current, roots);
    const source = repo.touch(path.join(lib, 'S', 'a.pdf'), 'A', 10, 10, 100);

    const added = repo.addFormatOf(source.id, path.join(lib, 'S', 'a.cbz'), { pageCount: 10, fileCount: 10, fileSize: 100 })!;

    expect(added.path).toBe(path.join(lib, 'S', 'a.cbz'));
    expect(db.prepare('SELECT path FROM library WHERE id = ?').get(added.id)).toEqual({ path: 'root:r1/S/a.cbz' });
    expect(repo.hasPath(path.join(lib, 'S', 'a.cbz'))).toBe(true);
    expect(repo.idOfPath(path.join(lib, 'S', 'a.cbz'))).toBe(added.id);
  });

  it('links the two entries as editions of one book, with a series and volume or with only a title', () => {
    const documented = pdfBook();
    const addedDocumented = library.addFormatOf(documented, '/lib/Serie/Tome 1.cbz', stats)!;
    const bare = library.touch('/lib/Standalone.pdf', 'Standalone', 10, 10, 100);
    const addedBare = library.addFormatOf(bare.id, '/lib/Standalone.cbz', { pageCount: 10, fileCount: 10, fileSize: 90 })!;

    const groups = editionGroups(library.list());

    for (const [pdf, cbz] of [
      [documented, addedDocumented],
      [bare.id, addedBare],
    ] as const) {
      expect(groups.get(pdf)!.map((edition) => edition.id).sort()).toEqual([pdf, cbz.id].sort());
      expect(groups.get(cbz.id)).toBe(groups.get(pdf));
    }
  });
});
