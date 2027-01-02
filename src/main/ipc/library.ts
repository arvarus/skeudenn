import type { IpcMainInvokeEvent } from 'electron';
import path from 'node:path';

import { SUPPORTED_COMIC_EXTENSIONS } from '../../shared/comic';
import { t } from '../../shared/i18n';
import {
  MAX_COVER_BYTES,
  type AddFileResult,
  type ImageScanProgress,
  type PickFoldersResult,
  type PickOrganizationFolderResult,
  type RelinkFolderResult,
  type ScanProgress,
  type ScanResult,
  type SetCoverResult,
} from '../../shared/library';
import { errorText } from '../../shared/errors';
import type { LibraryFolderRepository } from '../db/library-folder-repository';
import { logFileFailure } from '../logging/debug-log';
import type { LibraryRepository } from '../db/library-repository';
import type { SettingsRepository } from '../db/settings-repository';
import { isOnlineOnly } from '../services/cloud-files';
import type { DecoderClient } from '../decoder/decoder-client';
import type { ImageStatsScanner } from '../services/image-stats-scanner';
import type { CbrConverter } from '../services/cbr-conversion';
import type { Deflate64Converter } from '../services/deflate64-conversion';
import type { PdfConverter } from '../services/pdf-conversion';
import type { FolderCleaner } from '../services/folder-cleanup';
import type { FolderMerger } from '../services/folder-merge';
import { normalizeFolders } from '../services/folder-selection';
import { addFolderToLibrary } from '../services/library-add-folder';
import type { LibraryCleaner } from '../services/library-cleanup';
import { addComicFile, type AddedComicFile } from '../services/library-scanner';
import type { MissingFilesCheck } from '../services/missing-files';
import type { LibraryRemover } from '../services/library-removal';
import { NOTHING_ORGANIZED, type LibraryOrganizer, type Resynchronizer } from '../services/library-organization';
import type { StartupOrganization } from './startup-organization';
import { openErrorMessage } from '../services/open-error';
import { broadcast } from './broadcast';
import { lastOpenedDirectory } from './comic';
import type { NotifyDataChange } from './data-changes';
import { existingDirectory, openDialogFor } from './dialogs';
import { handle } from './handle';
import { PickedFolders } from './picked-folders';
import {
  MAX_PATH_LENGTH,
  args,
  booleanArg,
  expectBytes,
  expectIdArray,
  expectInteger,
  expectMetadataUpdate,
  expectNonEmptyString,
  expectStringArray,
  idArg,
  pageIndexArg,
  tokenArg,
} from './validate';

// Channel names are shared with preload.ts: keep them in sync.
export const LIBRARY_CHANNELS = {
  list: 'library:list',
  addFile: 'library:add-file',
  pickFolders: 'library:pick-folders',
  addFolders: 'library:add-folders',
  /** Main → renderer, while `addFolders` runs. */
  scanProgress: 'library:scan-progress',
  remove: 'library:remove',
  removeMany: 'library:remove-many',
  listFolders: 'library:list-folders',
  countFolderBooks: 'library:count-folder-books',
  countUnlinkedFolderBooks: 'library:count-unlinked-folder-books',
  removeFolder: 'library:remove-folder',
  removeUnlinkedFolder: 'library:remove-unlinked-folder',
  listUnlinkedFolders: 'library:list-unlinked-folders',
  relinkFolder: 'library:relink-folder',
  resync: 'library:resync',
  cancelResync: 'library:cancel-resync',
  resyncStatus: 'library:resync-status',
  takeStartupOrganization: 'library:take-startup-organization',
  /** Main → renderer: what the organization did after the start-up resynchronization is waiting (see `takeStartupOrganization`). */
  startupOrganization: 'library:startup-organization',
  takeMissingFiles: 'library:take-missing-files',
  removeMissingFiles: 'library:remove-missing-files',
  /** Main → renderer: the books whose file is missing are waiting (see `takeMissingFiles`). */
  missingFiles: 'library:missing-files',
  updateProgress: 'library:update-progress',
  updateRating: 'library:update-rating',
  updateTags: 'library:update-tags',
  updateMetadata: 'library:update-metadata',
  updateMetadataMany: 'library:update-metadata-many',
  thumbnail: 'library:thumbnail',
  setCover: 'library:set-cover',
  imageScanStatus: 'library:image-scan-status',
  /** Main → renderer, while the background measure of the pages runs. */
  imageScanProgress: 'library:image-scan-progress',
  pickOrganizationFolder: 'library:pick-organization-folder',
  organize: 'library:organize',
  countUnorganized: 'library:count-unorganized',
  organizeAll: 'library:organize-all',
  listMergeFolders: 'library:list-merge-folders',
  analyzeMerge: 'library:analyze-merge',
  mergeFolder: 'library:merge-folder',
  analyzeCleanup: 'library:analyze-cleanup',
  applyCleanup: 'library:apply-cleanup',
  cancelCleanup: 'library:cancel-cleanup',
  cancelRun: 'library:cancel-run',
  countConvertible: 'library:count-convertible',
  convertCbr: 'library:convert-cbr',
  countDeflate64: 'library:count-deflate64',
  convertDeflate64: 'library:convert-deflate64',
  pdfConversionStatus: 'library:pdf-conversion-status',
  analyzePdf: 'library:analyze-pdf',
  convertPdf: 'library:convert-pdf',
  emptyDeleted: 'library:empty-deleted',
  countOrphanFolders: 'library:count-orphan-folders',
  cleanFolders: 'library:clean-folders',
} as const;

/** Sends the state of the background measure to every open window (one being closed is skipped). */
export function broadcastImageScanProgress(progress: ImageScanProgress): void {
  broadcast(LIBRARY_CHANNELS.imageScanProgress, progress);
}

/**
 * Sends a run's progress to every open window (one being closed is skipped): the resynchronization started
 * at launch, which no window asked for, is shown by all of them.
 */
export function broadcastScanProgress(progress: ScanProgress): void {
  broadcast(LIBRARY_CHANNELS.scanProgress, progress);
}

/** Tells every window that the organization's outcome of the start-up resynchronization is waiting; announced without payload, so a window takes it once. */
export function announceStartupOrganization(): void {
  broadcast(LIBRARY_CHANNELS.startupOrganization);
}

/** Tells every window that the check at start-up found missing files; without payload, so a window takes them once. */
export function announceMissingFiles(): void {
  broadcast(LIBRARY_CHANNELS.missingFiles);
}

/** What {@link registerLibraryIpc} works with, built once in `main.ts`. */
export interface LibraryIpcDependencies {
  /** The library, as the active user sees it. */
  repo: LibraryRepository;
  /** The folders the library is built from. */
  folders: LibraryFolderRepository;
  /** The resynchronization with those folders. */
  resynchronizer: Resynchronizer;
  /** The settings (the last folder added, the organized folder). */
  settingsRepo: SettingsRepository;
  /** The decoder process: covers and page counts. */
  decoder: DecoderClient;
  /** Announces a write to every window. */
  notify: NotifyDataChange;
  /** The background measure of the pages. */
  imageScanner: ImageStatsScanner;
  /** The library organization. */
  organizer: LibraryOrganizer;
  /** The merge of a copied folder into the organized folder. */
  merger: FolderMerger;
  /** The cleaning of the non-image files of the archives. */
  cleaner: LibraryCleaner;
  /** The conversion of the CBR to CBZ. */
  converter: CbrConverter;
  /** Rewrites the Deflate64 CBZ. */
  deflate64: Deflate64Converter;
  /** The conversion of one book's scanned PDF to a CBZ. */
  pdfConverter: PdfConverter;
  /** The cleaning of the orphan folders. */
  folderCleaner: FolderCleaner;
  /** The removal of a selection of books. */
  remover: LibraryRemover;
  /** The user a long run is for is the one who started it, even if the app is switched to another meanwhile. */
  activeUser: () => string;
  /** What the organization did after the start-up resynchronization, until a window takes it. */
  startupOrganization: StartupOrganization;
  /** The check for missing files and the removal of what it found. */
  missingFiles: MissingFilesCheck;
}

/**
 * The listener that forwards a long run's progress to the window that started it over `library:scan-progress`.
 * The window may be gone (closed mid-run): dropping the update is enough.
 */
function scanProgressTo(event: IpcMainInvokeEvent): (progress: ScanProgress) => void {
  return (progress) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send(LIBRARY_CHANNELS.scanProgress, progress);
    }
  };
}

export function registerLibraryIpc({
  repo,
  folders,
  resynchronizer,
  settingsRepo,
  decoder,
  notify,
  imageScanner,
  organizer,
  merger,
  cleaner,
  converter,
  deflate64,
  pdfConverter,
  folderCleaner,
  remover,
  activeUser,
  startupOrganization,
  missingFiles,
}: LibraryIpcDependencies): void {
  /** The folders of a dialog waiting for its confirmation (`pickFolders`, then `addFolders`). */
  const pickedFolders = new PickedFolders();
  /** Which books the user sees changed with their folders: the views load them again. */
  const notifyVisibility = () => {
    notify({ scope: 'library' });
    notify({ scope: 'readingLists' });
  };
  /** Announces the new state of entries a handler just wrote (the ones that still exist). */
  const notifyUpserted = (...ids: string[]) => {
    const upserted = ids.flatMap((id) => repo.get(id) ?? []);
    if (upserted.length > 0) notify({ scope: 'library', upserted });
  };

  handle(LIBRARY_CHANNELS.list, args(), () => repo.list());

  handle(LIBRARY_CHANNELS.addFile, args(), async (event): Promise<AddFileResult> => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs:addFile'),
      properties: ['openFile'],
      filters: [{ name: t('dialogs:comicFiles'), extensions: [...SUPPORTED_COMIC_EXTENSIONS] }],
      defaultPath: await lastOpenedDirectory(repo),
    };
    const { canceled, filePaths } = await openDialogFor(event, options);
    if (canceled || filePaths.length === 0) {
      return { status: 'cancelled' };
    }

    // Held from here to the end, the organization included: a walk or a move must not meet this one.
    if (!organizer.lock.tryStart('add')) return { status: 'error', message: organizer.lock.busyMessage() };
    try {
      const filePath = filePaths[0];
      const title = path.basename(filePath, path.extname(filePath));
      let added: AddedComicFile;
      try {
        // Same path as a scanned file: the `.nfo`, else the decoder counts the pages and caches the cover.
        added = await addComicFile(repo, filePath, (file) => decoder.inspect(file), activeUser());
      } catch (error) {
        logFileFailure('add file', filePath, error);
        return { status: 'error', message: openErrorMessage(error) };
      }
      if (added.status === 'exists') return { status: 'exists', title };
      // New or newly visible: the library slice reloads (a targeted upsert would need the entry's id).
      notify({ scope: 'library' });
      notify({ scope: 'readingLists' });
      const organization = added.createdId
        ? await organizer.afterAdd([{ id: added.createdId, path: filePath }])
        : NOTHING_ORGANIZED;
      void imageScanner.kick();
      return { status: 'added', title, organization };
    } finally {
      organizer.lock.end();
    }
  });

  // First step of adding folders: the native dialog (several folders), whose answer stays here. The renderer only gets
  // the names to confirm and a token; it sends the token back, with the watch choice, to `addFolders`.
  handle(LIBRARY_CHANNELS.pickFolders, args(), async (event): Promise<PickFoldersResult> => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs:addFolders'),
      properties: ['openDirectory', 'multiSelections'],
      // Where the previous folders were added, when it is still there.
      defaultPath: await existingDirectory(settingsRepo.getAll().lastScanFolder),
    };
    const { canceled, filePaths } = await openDialogFor(event, options);
    // The same list the addition scans, so the confirmation shows what will happen.
    const picked = normalizeFolders(filePaths);
    if (canceled || picked.length === 0) {
      return { status: 'cancelled' };
    }
    return {
      status: 'ok',
      token: pickedFolders.add(picked),
      folders: picked.map((folder) => ({ name: path.basename(folder) || folder, path: folder })),
    };
  });

  handle(LIBRARY_CHANNELS.addFolders, args(tokenArg, booleanArg), async (event, token, watch): Promise<ScanResult> => {
    // An unknown, expired or already used token: nothing was picked, nothing to add.
    const picked = pickedFolders.take(token);
    if (!picked) return { status: 'cancelled' };
    return addFolderToLibrary(
      { repo, folders, settings: settingsRepo, decoder, notify, imageScanner, organizer, activeUser },
      picked,
      { watch },
      scanProgressTo(event),
    );
  });

  handle(LIBRARY_CHANNELS.pickOrganizationFolder, args(), async (event): Promise<PickOrganizationFolderResult> => {
    const options: Electron.OpenDialogOptions = {
      title: t('dialogs:chooseOrganizationFolder'),
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: await existingDirectory(settingsRepo.getAll().libraryOrganizationFolder),
    };
    const { canceled, filePaths } = await openDialogFor(event, options);
    if (canceled || filePaths.length === 0) {
      return { status: 'cancelled' };
    }
    const folder = filePaths[0];
    settingsRepo.set('libraryOrganizationFolder', folder);
    // Watched like the folders added from the library: a comic dropped there is found by a resynchronization.
    folders.add(folder);
    repo.adoptRoots();
    notify({ scope: 'settings', values: { libraryOrganizationFolder: folder } });
    notifyVisibility();
    return { status: 'ok', folder };
  });

  handle(
    LIBRARY_CHANNELS.organize,
    args((value) => expectNonEmptyString(value, 'token', 100)),
    (_event, token) => organizer.organize(token),
  );

  handle(LIBRARY_CHANNELS.countUnorganized, args(), () => organizer.countUnorganized());

  // Progress goes over the scan channel, which the settings page already follows for a resynchronization.
  handle(LIBRARY_CHANNELS.organizeAll, args(), (event) =>
    organizer.organizeAll(scanProgressTo(event)),
  );

  // The folder is named by its id, never a path. The merge reports over the scan channel, like the other runs.
  handle(LIBRARY_CHANNELS.listMergeFolders, args(), () => merger.folders());

  handle(LIBRARY_CHANNELS.analyzeMerge, args(idArg), (_event, folderId) => merger.analyze(folderId));

  handle(LIBRARY_CHANNELS.mergeFolder, args(tokenArg), (event, token) => merger.merge(token, scanProgressTo(event)));

  // Both steps report over the scan channel, which the library page already follows.
  handle(
    LIBRARY_CHANNELS.analyzeCleanup,
    args((ids) => expectIdArray(ids, 'ids')),
    (event, ids) =>
      cleaner.analyze(ids, scanProgressTo(event)),
  );

  handle(
    LIBRARY_CHANNELS.applyCleanup,
    args(
      (token) => expectNonEmptyString(token, 'token', 100),
      (kept) => expectStringArray(kept, 'keptExtensions'),
    ),
    (event, token, kept) =>
      cleaner.apply(token, kept, scanProgressTo(event)),
  );

  // Any window may stop it, like the resynchronization: there is one cleanup at a time.
  handle(LIBRARY_CHANNELS.cancelCleanup, args(), () => cleaner.cancel());

  // Stops whatever run over the library files is going (any window may, as for the resynchronization): the one holding
  // the shared lock, and the analysis of the books' cleanup, which only reads and so doesn't take the lock.
  handle(LIBRARY_CHANNELS.cancelRun, args(), () => {
    const lockedRun = organizer.lock.cancel();
    const analysis = cleaner.cancel();
    return lockedRun || analysis;
  });

  handle(LIBRARY_CHANNELS.countConvertible, args(), () => converter.count());

  // Progress goes over the scan channel, like the organization of the whole library.
  handle(LIBRARY_CHANNELS.convertCbr, args(), (event) =>
    converter.convert(scanProgressTo(event)),
  );

  handle(LIBRARY_CHANNELS.countDeflate64, args(), (event) => deflate64.count(scanProgressTo(event)));

  handle(LIBRARY_CHANNELS.convertDeflate64, args(), (event) => deflate64.convert(scanProgressTo(event)));

  // The book is named by its id, never a path. Both runs report over the scan channel, which the book's window follows.
  handle(LIBRARY_CHANNELS.pdfConversionStatus, args(idArg), (_event, id) => pdfConverter.status(id));

  handle(LIBRARY_CHANNELS.analyzePdf, args(idArg), (event, id) => pdfConverter.analyze(id, scanProgressTo(event)));

  handle(LIBRARY_CHANNELS.convertPdf, args(idArg, booleanArg), async (event, id, keepPdf) => {
    const result = await pdfConverter.convert(id, keepPdf, scanProgressTo(event));
    // The CBZ's pages are still to be measured, whether it is a new book (PDF kept) or replaces the PDF.
    if (result.status === 'ok') void imageScanner.kick();
    return result;
  });

  handle(LIBRARY_CHANNELS.emptyDeleted, args(), (event) => converter.emptyDeleted(scanProgressTo(event)));

  handle(LIBRARY_CHANNELS.countOrphanFolders, args(), () => folderCleaner.count());

  handle(LIBRARY_CHANNELS.cleanFolders, args(), (event) =>
    folderCleaner.clean(scanProgressTo(event)),
  );

  handle(LIBRARY_CHANNELS.listFolders, args(), () => folders.list());

  // What the active user would lose sight of by forgetting a folder, for the confirmation.
  handle(
    LIBRARY_CHANNELS.countFolderBooks,
    args((value) => expectNonEmptyString(value, 'folder', MAX_PATH_LENGTH)),
    (_event, folder) => repo.countHiddenWithout(folders.idsAt(folder)),
  );

  handle(LIBRARY_CHANNELS.countUnlinkedFolderBooks, args(idArg), (_event, id) => repo.countHiddenWithout([id]));

  handle(
    LIBRARY_CHANNELS.removeFolder,
    args((value) => expectNonEmptyString(value, 'folder', MAX_PATH_LENGTH)),
    (_event, folder) => {
      folders.remove(folder);
      notifyVisibility();
    },
  );

  // Like removeFolder, but by id, since an unlinked folder has no path here. It only stops being watched by the
  // active user.
  handle(LIBRARY_CHANNELS.removeUnlinkedFolder, args(idArg), (_event, id) => {
    const removed = folders.removeById(id);
    if (removed) notifyVisibility();
    return removed;
  });

  handle(LIBRARY_CHANNELS.listUnlinkedFolders, args(), () => folders.unlinked());

  // The renderer names the folder to find by its id and the main process asks where it is on this machine.
  handle(
    LIBRARY_CHANNELS.relinkFolder,
    args((value) => expectNonEmptyString(value, 'id', 100)),
    async (event, id): Promise<RelinkFolderResult> => {
      const known = folders.unlinked().find((folder) => folder.id === id);
      if (!known) {
        return { status: 'error', message: t('errors:library.unknownFolder') };
      }
      const options: Electron.OpenDialogOptions = {
        title: t('dialogs:relinkFolder', { folder: known.path }),
        properties: ['openDirectory'],
        defaultPath: await existingDirectory(known.path),
      };
      const { canceled, filePaths } = await openDialogFor(event, options);
      if (canceled || filePaths.length === 0) {
        return { status: 'cancelled' };
      }
      folders.relink(id, filePaths[0]);
      repo.adoptRoots();
      // The folder found may be the shared organized folder, whose path every window shows.
      notify({ scope: 'settings', values: { libraryOrganizationFolder: settingsRepo.getAll().libraryOrganizationFolder } });
      // Relinked onto a folder the library already knows, two entries may have become one.
      notifyVisibility();
      // The comics found again may not have been measured yet.
      void imageScanner.kick();
      return { status: 'ok' };
    },
  );

  handle(LIBRARY_CHANNELS.resync, args(), (event) =>
    resynchronizer.run(scanProgressTo(event)),
  );

  // Whichever window started the run (or the start-up): any window may stop it.
  handle(LIBRARY_CHANNELS.cancelResync, args(), () => resynchronizer.cancel());
  handle(LIBRARY_CHANNELS.resyncStatus, args(), () => resynchronizer.progress());
  handle(LIBRARY_CHANNELS.takeStartupOrganization, args(), () => startupOrganization.take());

  handle(LIBRARY_CHANNELS.takeMissingFiles, args(), () => missingFiles.take());
  // Only books of the check named by the token can be removed, and each is looked at again first.
  handle(
    LIBRARY_CHANNELS.removeMissingFiles,
    args(tokenArg, (ids) => expectIdArray(ids, 'ids')),
    (_event, token, ids) => missingFiles.remove(token, ids),
  );

  // Through the remover, under the shared lock like a removal of several books.
  handle(LIBRARY_CHANNELS.remove, args(idArg, booleanArg), (_event, id, deleteFile) => remover.removeOne(id, deleteFile));

  // Progress goes over the scan channel, which both the library page and the settings page follow.
  handle(
    LIBRARY_CHANNELS.removeMany,
    args((ids) => expectIdArray(ids, 'ids'), booleanArg),
    (event, ids, deleteFiles) => remover.removeMany(ids, deleteFiles, scanProgressTo(event)),
  );

  handle(LIBRARY_CHANNELS.updateProgress, args(idArg, pageIndexArg), (_event, id, currentPage) => {
    repo.updateProgress(id, currentPage);
    notifyUpserted(id);
  });

  handle(
    LIBRARY_CHANNELS.updateRating,
    args(idArg, (rating) => expectInteger(rating, 'rating', 0, 5)),
    (_event, id, rating) => {
      repo.updateRating(id, rating);
      notifyUpserted(id);
    },
  );

  handle(
    LIBRARY_CHANNELS.updateTags,
    args(idArg, (tags) => expectStringArray(tags, 'tags')),
    (_event, id, tags) => {
      repo.updateTags(id, tags);
      notifyUpserted(id);
    },
  );

  // Generated on the spot when missing: books added before thumbnails existed, or by an import
  // whose rebuild hasn't reached them yet.
  // A cloud placeholder is never opened for it (that would download the file): its cached cover or none.
  handle(LIBRARY_CHANNELS.thumbnail, args(idArg), async (_event, id) => {
    const entry = repo.get(id);
    if (!entry) return null;
    const cachedOnly = await isOnlineOnly(entry.path);
    return decoder.thumbnail(entry.path, undefined, cachedOnly).catch(() => null);
  });

  // The renderer sends the picture already cropped to the cover's proportions (from an uploaded file or a page of the book).
  handle(
    LIBRARY_CHANNELS.setCover,
    args(idArg, (value) => expectBytes(value, 'image', MAX_COVER_BYTES)),
    async (_event, id, image): Promise<SetCoverResult> => {
      const entry = repo.get(id);
      if (!entry) return { status: 'error', message: t('errors:library.coverUnknownBook') };
      try {
        await decoder.setThumbnail(entry.path, image);
        return { status: 'ok' };
      } catch (error) {
        return {
          status: 'error',
          message: t('errors:library.coverFailed', { message: errorText(error) }),
        };
      }
    },
  );

  handle(LIBRARY_CHANNELS.imageScanStatus, args(), () => imageScanner.status());

  handle(LIBRARY_CHANNELS.updateMetadata, args(idArg, expectMetadataUpdate), (_event, id, update) => {
    const updated = repo.updateMetadata(id, update);
    if (updated) notify({ scope: 'library', upserted: [updated] });
    return updated;
  });

  handle(
    LIBRARY_CHANNELS.updateMetadataMany,
    args((ids) => expectIdArray(ids, 'ids'), expectMetadataUpdate),
    (_event, ids, update) => {
      const updated = repo.updateMetadataMany(ids, update);
      if (updated.length > 0) notify({ scope: 'library', upserted: updated });
      return updated.length;
    },
  );
}
