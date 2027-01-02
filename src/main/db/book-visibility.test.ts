import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';

import { FolderBookVisibility } from './book-visibility';
import { buildExport } from './export-service';
import { applyImport, parseExport } from './import-service';
import { LibraryFolderRepository } from './library-folder-repository';
import { LibraryRepository } from './library-repository';
import { PathRoots } from './path-roots';
import { ReadingListRepository } from './reading-list-repository';
import { migrate } from './schema';
import { SettingsRepository } from './settings-repository';
import { StatsRepository } from './stats-repository';
import { UserRepository } from './user-repository';

const at = (...parts: string[]) => path.resolve('/skeudenn-visibility', ...parts);

describe('book visibility', () => {
  let db: DatabaseSync;
  let user: string;
  let roots: PathRoots;
  let repo: LibraryRepository;
  let folders: LibraryFolderRepository;
  let settings: SettingsRepository;
  let lists: ReadingListRepository;
  let stats: StatsRepository;
  let other: string;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    migrate(db);
    user = 'default';
    const active = () => user;
    const created = new UserRepository(db).create('Other');
    other = created.status === 'ok' ? created.user.id : '';
    roots = new PathRoots();
    const visibility = new FolderBookVisibility(db, roots);
    repo = new LibraryRepository(db, active, roots, visibility);
    folders = new LibraryFolderRepository(db, roots, active);
    settings = new SettingsRepository(db, active, folders);
    lists = new ReadingListRepository(db, active, visibility);
    stats = new StatsRepository(db, active, visibility);
  });

  const add = (file: string) => {
    repo.register(file, path.basename(file), 10, 10, 100);
    return repo.idOfPath(file) as string;
  };
  const seen = (as = 'default') => {
    user = as;
    return repo
      .list()
      .map((entry) => entry.path)
      .sort();
  };

  it('shows a book to those who watch its folder, and hides it again without losing anything', () => {
    folders.add(at('mine'));
    const id = add(at('mine', 'a.cbz'));
    repo.updateRating(id, 4);
    repo.updateProgress(id, 9);
    stats.addReadingTime(id, 60);
    const created = lists.create('Pile');
    const listId = created.status === 'ok' ? created.list.id : '';
    lists.addEntry(listId, id);

    expect(seen()).toEqual([at('mine', 'a.cbz')]);
    expect(seen(other)).toEqual([]);
    expect(repo.get(id)).toBeNull();
    // A hidden book acts like one that isn't there.
    repo.updateRating(id, 1);
    expect(repo.updateMetadata(id, { series: 'S' })).toBeNull();
    expect(repo.files()).toEqual([]);

    user = 'default';
    folders.remove(at('mine'));
    expect(seen()).toEqual([]);
    expect(lists.get(listId)?.entryIds).toEqual([]);
    expect(stats.get()).toEqual({ finished: [], days: [] });
    expect(stats.history()).toEqual([]);
    // Nobody watches it: it doesn't become everyone's.
    expect(seen(other)).toEqual([]);

    user = 'default';
    folders.add(at('mine'));
    expect(repo.get(id)).toMatchObject({ rating: 4, currentPage: 9, series: null });
    expect(lists.get(listId)?.entryIds).toEqual([id]);
    expect(stats.get().finished).toHaveLength(1);
    expect(stats.history()).toHaveLength(1);
  });

  it('shows the organized folder to everyone, whether the organization is on or not', () => {
    settings.set('libraryOrganizationFolder', at('shared'));
    settings.set('libraryOrganization', 'off');
    add(at('shared', 'a.cbz'));

    expect(seen()).toEqual([at('shared', 'a.cbz')]);
    expect(seen(other)).toEqual([at('shared', 'a.cbz')]);
  });

  it('counts the library folders located inside a watched or shared one', () => {
    folders.add(at('comics'));
    user = other;
    folders.add(at('comics', 'manga'));
    const id = add(at('comics', 'manga', 'a.cbz'));
    add(at('comics', 'b.cbz'));

    expect(seen()).toEqual([at('comics', 'b.cbz'), at('comics', 'manga', 'a.cbz')]);
    expect(seen(other)).toEqual([at('comics', 'manga', 'a.cbz')]);
    expect(repo.isVisible(id, 'default')).toBe(true);
  });

  it('follows a book from its new place', () => {
    settings.set('libraryOrganizationFolder', at('shared'));
    folders.add(at('mine'));
    const id = add(at('mine', 'a.cbz'));
    expect(seen(other)).toEqual([]);

    repo.updatePath(id, at('shared', 'a.cbz'));

    expect(seen(other)).toEqual([at('shared', 'a.cbz')]);
  });

  it('keeps the books a user added on their own, until the user is deleted (the book stays)', () => {
    const id = add(at('loose', 'a.cbz'));
    expect(seen()).toEqual([]);

    repo.claim(id, other);

    expect(seen(other)).toEqual([at('loose', 'a.cbz')]);
    expect(seen()).toEqual([]);
    expect(repo.claimIfHidden(id, other)).toBe(false);

    new UserRepository(db).remove(other);
    expect(repo.paths()).toEqual([at('loose', 'a.cbz')]);
  });

  it('does not pin a book a folder already shows', () => {
    folders.add(at('mine'));
    const id = add(at('mine', 'a.cbz'));

    expect(repo.claimIfHidden(id)).toBe(false);
    folders.remove(at('mine'));

    expect(seen()).toEqual([]);
  });

  it('gives a second format the visibility of the first', () => {
    const id = add(at('loose', 'a.pdf'));
    repo.claim(id, other);

    repo.addFormatOf(id, at('loose', 'a.cbz'), { pageCount: 10, fileCount: 10, fileSize: 1 });

    expect(seen(other)).toEqual([at('loose', 'a.cbz'), at('loose', 'a.pdf')]);
    expect(seen()).toEqual([]);
  });

  it('keeps the places of hidden books in a list when it is reordered or changed', () => {
    folders.add(at('mine'));
    folders.add(at('kept'));
    const a = add(at('kept', 'a.cbz'));
    const hidden = add(at('mine', 'h.cbz'));
    const b = add(at('kept', 'b.cbz'));
    const created = lists.create('Pile');
    const listId = created.status === 'ok' ? created.list.id : '';
    lists.addEntries(listId, [a, hidden, b]);
    folders.remove(at('mine'));

    // A hidden book can't be added, as one that isn't there.
    expect(lists.addEntry(listId, hidden)).toMatchObject({ status: 'error' });
    expect(lists.reorder(listId, [b, a])).toMatchObject({ status: 'ok' });
    lists.removeEntry(listId, a);
    folders.add(at('mine'));

    expect(lists.get(listId)?.entryIds).toEqual([b, hidden]);
  });

  it('exports what the user sees and shows them what they import', () => {
    folders.add(at('mine'));
    add(at('mine', 'a.cbz'));
    const data = parseExport(JSON.stringify(buildExport(repo, settings, lists)));
    user = other;
    expect(buildExport(repo, settings, lists).library).toEqual([]);

    applyImport(db, repo, settings, lists, data);

    expect(seen(other)).toEqual([at('mine', 'a.cbz')]);
    expect(repo.paths()).toHaveLength(1);
  });

  it('clears every book, hidden ones included', () => {
    add(at('loose', 'a.cbz'));

    expect(repo.clear()).toBe(1);
    expect(repo.paths()).toEqual([]);
  });

  it('keeps the books of a merged entry visible to those who saw either', () => {
    folders.add(at('mine'));
    const id = add(at('mine', 'a.cbz'));
    db.prepare(
      `INSERT INTO library (id, path, title, page_count, added_at, last_opened_at, visible_to_all)
       VALUES ('twin', ?, 'a', 10, '2000-01-01', '2000-01-01', 0)`,
    ).run(at('mine', 'a.cbz'));
    repo.claim(id, other);

    repo.adoptRoots();

    expect(repo.paths()).toHaveLength(1);
    expect(seen(other)).toEqual([at('mine', 'a.cbz')]);
  });
});
