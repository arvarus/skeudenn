/**
 * Preload script: the only bridge between the renderer and the main process.
 * Expose a minimal, explicit API via contextBridge — never the raw ipcRenderer.
 * See https://www.electronjs.org/docs/latest/tutorial/process-model#preload-scripts
 * @module
 */
import { contextBridge, ipcRenderer } from 'electron';

import type { AchievementId, UnlockedAchievement } from './shared/achievements';
import type { AppInfo, AppLink, UpdateCheckResult } from './shared/app';
import type { AuthorSearchProviderId } from './shared/author-search';
import type { ComicPage, OpenComicResult } from './shared/comic';
import type { DataChange } from './shared/data-changes';
import type { DebugModeState, OpenLogsResult, RendererErrorKind, SetDebugModeResult } from './shared/debug';
import type {
  ClearCacheResult,
  ClearLibraryResult,
  BackupList,
  BackupResult,
  DatabaseLocation,
  DatabaseLocationResult,
  RestoreBackupResult,
  ExportResult,
  ImportResult,
} from './shared/data';
import type {
  AddFileResult,
  AnalyzePdfResult,
  ImageScanProgress,
  MergeAnalysisResult,
  MergeFolderResult,
  MergeFoldersResult,
  LibraryEntry,
  MetadataUpdate,
  OrganizeResult,
  PickFoldersResult,
  PickOrganizationFolderResult,
  RelinkFolderResult,
  CleanupAnalysisResult,
  ConvertCbrResult,
  ConvertDeflate64Result,
  ConvertPdfResult,
  Deflate64CountResult,
  CleanFoldersResult,
  ConvertCountResult,
  EmptyDeletedResult,
  MissingFiles,
  OrganizationOutcome,
  OrphanFoldersCountResult,
  PdfConversionStatus,
  CleanupResult,
  RemoveEntryResult,
  RemoveMissingResult,
  RemoveEntriesResult,
  UnlinkedFolder,
  ResyncResult,
  UnorganizedCountResult,
  ScanProgress,
  ScanResult,
  SetCoverResult,
} from './shared/library';
import type { MetadataPageResult, MetadataQuery, MetadataSearchResult } from './shared/metadata';
import type { ReadingList, ReadingListAddResult, ReadingListOrderResult, ReadingListResult } from './shared/reading-list';
import type { ApiKeys, AppSettings, PublicSettings } from './shared/settings';
import type { ReadingHistoryEntry, ReadingStats } from './shared/stats';
import type { PickAvatarResult, UserResult, UsersState } from './shared/users';

/** The app itself (versions, OS languages, project links), as `window.skeudenn.app`. */
export interface AppApi {
  /** The first call of the page, made once its start-up spinner is painted: the main process then opens the database and registers the handlers of the other channels, and resolves when they are ready. Nothing that reads the database may be called before. */
  start(): Promise<void>;
  /** Versions of the app, Electron, Chromium, Node.js and V8, and the OS and CPU architecture. */
  getInfo(): Promise<AppInfo>;
  /** The OS's preferred languages (BCP 47 tags, most preferred first), to resolve the `system` language setting as the main process does. */
  getSystemLanguages(): Promise<string[]>;
  /** Opens one of the project's pages (repository, documentation…) in the default browser. */
  openLink(link: AppLink): Promise<void>;
  /** Opens, in the default browser, a search for an author on one of the reference sites (`AUTHOR_SEARCH_PROVIDERS`). The main process builds the address from the site's key and the name (a "Last, First" name is flipped, at most `MAX_AUTHOR_NAME_LENGTH` characters) and opens only an `https:` URL on that site's own host; an unknown site or an empty name rejects. */
  openAuthorSearch(provider: AuthorSearchProviderId, name: string): Promise<void>;
  /** Asks GitHub whether a release newer than the running version is published; a network failure comes back as an `error` result, not a rejection. */
  checkUpdate(): Promise<UpdateCheckResult>;
  /** The token of the comic the operating system asked to open (double click in the file explorer, "Open with…", a second launch with a file), or `null`; it is handed out once and opens like a `comic.pickFile` token. */
  takeLaunchFile(): Promise<string | null>;
  /** Subscribes to the main process's `app:launch-file` push, sent when such a comic is waiting (call `takeLaunchFile` then); returns the unsubscribe function. */
  onLaunchFile(listener: () => void): () => void;
}

/** The debug mode (log files for bug reports), as `window.skeudenn.debug`. */
export interface DebugApi {
  /** The saved choice, and whether `--debug` turned the logs on for this session. */
  getState(): Promise<DebugModeState>;
  /** Saves the choice for the whole installation and applies it at once; an error result when it can't be saved. */
  setEnabled(enabled: boolean): Promise<SetDebugModeResult>;
  /** Shows the logs folder in the file manager; `empty` when no log was written yet. */
  openLogsFolder(): Promise<OpenLogsResult>;
  /** Records an error of the page in the logs (ignored when the debug mode is off; limited to 20 a minute, each description to `MAX_RENDERER_ERROR_LENGTH` characters). */
  reportError(kind: RendererErrorKind, description: string): Promise<void>;
}

/** Opening and reading comics, as `window.skeudenn.comic`. */
export interface ComicApi {
  /** Opens a native file picker; resolves to an opaque token for the chosen file (to pass to `open`), or null if cancelled. The renderer never learns the path.
   * `addToLibrary` is true for the library's "add a file" (opening the token then always adds the book) and false for the reader's "open a file" (the book is added only if the `addOpenedBooksToLibrary` setting is on).
   */
  pickFile(addToLibrary: boolean): Promise<string | null>;
  /** Opens a comic and registers it in the library (or refreshes its entry); resolves with its saved page.
   * `ref` is a library entry id or a token from `pickFile`, never a path. A file that can't be opened (moved, deleted, corrupted, unsupported) resolves to an error result
   * with a message in the interface language, rather than rejecting.
   */
  open(ref: string): Promise<OpenComicResult>;
  /** Reads one page (0-based) of a comic opened with `open`, as image bytes. */
  readPage(id: string, index: number): Promise<ComicPage>;
  /** Closes a comic opened with `open`, releasing its archive in the main process. */
  close(id: string): Promise<void>;
}

/** The library and its per-entry fields, as `window.skeudenn.library`. */
export interface LibraryApi {
  /** Every library entry the active user sees (ADR 0045), most recently opened first. */
  list(): Promise<LibraryEntry[]>;
  /** Opens a native file picker, then adds the chosen comic to the library without opening it (one another user added is shown to the active user, not added twice); an unreadable file resolves to an error result rather than rejecting. The library organization then moves it, or offers to (`organization`). */
  addFile(): Promise<AddFileResult>;
  /** First step of adding folders: opens a native directory picker (several folders can be chosen) and keeps the answer in the main process, which never lets the renderer name a path. Resolves with a single-use `token` and the `folders` to show in the confirmation (those picked, minus repeats and any folder inside another picked one; their paths are for display only), or `cancelled`. */
  pickFolders(): Promise<PickFoldersResult>;
  /** Second step: adds every comic found under the folders of a `pickFolders` token, recursively, one folder after the other, reporting through `onScanProgress` (each progress then names the folder, `folder`). With `watch`, the folders become library folders, which `resync` walks again; without, nothing is remembered about them and their comics behave like files added one by one. The library organization then moves them all, or offers to (`organization`, once). `cancelRun()` stops the scan before its next file (`cancelled: true`): the comics added stay, the folders not started are skipped, and none is organized. Resolves with `cancelled` for an unknown, expired or already used token; an error result when another run on the files is in progress. */
  addFolders(token: string, watch: boolean): Promise<ScanResult>;
  /** Opens a native directory picker and makes the chosen folder the library organization's folder for every user (the `libraryOrganizationFolder` setting, which `settings.set` refuses), also remembered among the folders the active user's `resync` walks (every user's does while the organization is on). */
  pickOrganizationFolder(): Promise<PickOrganizationFolderResult>;
  /** Moves into the organized folder the comics an addition offered to move (`organization.pending.token` of its result), each into its own subfolder; a token works once. */
  organize(token: string): Promise<OrganizeResult>;
  /** How many library comics aren't in their place in the organized folder yet; an error result when the organization is off or its folder unreachable. */
  countUnorganized(): Promise<UnorganizedCountResult>;
  /** Moves every library comic not in its place yet into the organized folder (its own subfolder each), whenever it was added. Reports through `onScanProgress`; an error result when the organization is off, its folder unreachable, or a resynchronization or another organization is running. `cancelRun()` stops it before its next comic (`cancelled: true`). */
  organizeAll(): Promise<OrganizeResult>;
  /** The library folders, watched or not, that hold books outside the organized folder (never that folder itself), with how many; an error result when the organized library is off. */
  listMergeFolders(): Promise<MergeFoldersResult>;
  /** First step of merging a copied folder: pairs the books of the folder `folderId` (an `id` of `listMergeFolders`), whoever sees them, with their copies in the organized folder (same file name, case ignored, and same size, one to one) and counts what matches; a copy whose file is gone is left out (folders are only listed, no file is read). An error result when the organized folder is unreachable. Writes nothing; the result's `token` is what `mergeFolder()` takes. */
  analyzeMerge(folderId: string): Promise<MergeAnalysisResult>;
  /** Second step: backs up the database (nothing is merged if that fails), then merges each pair of the analysis `token` that still holds into the copy in the organized folder, which takes every user's progress, rating, tags, dates, reading-list places and reading time. No file is touched. As soon as a book is merged, no user watches the old folder any more, and those who did keep seeing what remains in it; the database is then compacted. Progress goes over `onScanProgress`; `cancelRun()` stops it before its next book (`cancelled: true`). The token works once. */
  mergeFolder(token: string): Promise<MergeFolderResult>;
  /** First step of cleaning the books: lists the files that are not images in the CBZ of `ids` (the whole library when empty), grouped by extension, without touching anything. Progress goes over `onScanProgress`. The result's `token` is what `applyCleanup()` takes. */
  analyzeCleanup(ids: string[]): Promise<CleanupAnalysisResult>;
  /** Second step: rewrites the archives of the analysis `token` without those files, except the kinds whose extension (`.xml`, empty for none) is in `keptExtensions`. The original is replaced only once the new archive has been checked. The token works once. */
  applyCleanup(token: string, keptExtensions: string[]): Promise<CleanupResult>;
  /** Stops the step of cleaning the books in progress (`analyzeCleanup` or `applyCleanup`) before its next book; the book being read or rewritten is finished. A stopped analysis resolves with `cancelled` and leaves no plan; a stopped rewrite resolves with `cancelled: true`, the books already cleaned staying so. False when no cleanup is running. */
  cancelCleanup(): Promise<boolean>;
  /** Stops the run over the library files in progress, whichever it is and whichever window started it: `addFolders`, `organize`, `organizeAll`, `convertCbr`, `countDeflate64`, `convertDeflate64`, `convertPdf`, `emptyDeleted`, `cleanFolders`, `removeMany`, `resync`, `mergeFolder`, `applyCleanup`, and `analyzeCleanup` and `analyzePdf` too. The run stops before its next item (book, folder, file): the one being moved, rewritten or converted is finished, and what was done stays and is announced. It then resolves with `cancelled: true` (`{ status: 'cancelled' }` for `countDeflate64`, `analyzeCleanup`, `analyzePdf` and `convertPdf`, which yield no partial result). False when nothing is running or a stop was already asked. */
  cancelRun(): Promise<boolean>;
  /** How many CBR of the organized folder `convertCbr()` would convert, and what its `.deletedBySkeudenn` folder holds; an error when the organization is off or its folder unreachable. */
  countConvertible(): Promise<ConvertCountResult>;
  /** Writes each CBR of the organized folder as a CBZ beside it, points the book at it (progress, rating, tags and lists are kept) and moves the CBR to `.deletedBySkeudenn` at the root of the organized folder. Progress goes over `onScanProgress`; `cancelRun()` stops it before its next book (`cancelled: true`). */
  convertCbr(): Promise<ConvertCbrResult>;
  /** How many CBZ of the library use the Deflate64 compression, which the reader can't inflate (`convertDeflate64()` rewrites them). Opens every CBZ, so progress goes over `onScanProgress`; an error result when another run on the files is in progress. Stopped by `cancelRun()`, it resolves with `cancelled` and keeps nothing for the next conversion. */
  countDeflate64(): Promise<Deflate64CountResult>;
  /** Rewrites each Deflate64 CBZ of the library with standard compression, in place: the book keeps its path, progress, rating, tags and lists. The original is replaced only once the new archive has been checked. Progress goes over `onScanProgress`; an error result when another run on the files is in progress. `cancelRun()` stops it before its next book (`cancelled: true`). */
  convertDeflate64(): Promise<ConvertDeflate64Result>;
  /** Whether the book `id`, a PDF, can be converted to a CBZ (`convertPdf()`): it must be inside the organized folder (the organization on and its folder reachable) with its file here, not a cloud placeholder not downloaded yet. Otherwise says why (`reason`), for the hint of a disabled button. Reads nothing of the PDF. */
  pdfConversionStatus(id: string): Promise<PdfConversionStatus>;
  /** First step of converting a PDF book to a CBZ: reads the whole PDF in the decoder process and says whether every page is a scanned JPEG image that a CBZ can hold as it is (`convertible`, with the page count), or not (`unsupported`, with how many pages aren't). Writes nothing. Progress, page by page, goes over `onScanProgress`; `cancelRun()` stops it (`cancelled`). An error result when the book can't be converted (see `pdfConversionStatus()`), the PDF can't be read or another run on the files is in progress. */
  analyzePdf(id: string): Promise<AnalyzePdfResult>;
  /** Second step: writes the PDF book `id` as a CBZ of the PDF's original JPEG images, byte for byte, beside it, once checked. Without `keepPdf` the book keeps its id (progress, rating, tags, details and lists are kept for every user) and now points at the CBZ, and the PDF moves to `.deletedBySkeudenn` at the root of the organized folder. With `keepPdf` the PDF and its book stay exactly as they are and the CBZ becomes a new book of the library (own id), carrying a copy of the PDF's details and credits and of every user's progress, rating, tags and dates, but in none of the reading lists; the PDF's cover and `.nfo` are copied beside it when the names differ, and the library shows the two as formats of one book. Only the boolean is sent, the book being named by its id. Progress, page by page, goes over `onScanProgress`; `cancelRun()` stops it before its next page (`cancelled`). On a stop or a failure the PDF and the book are left as they were and no new book is made. An error result when the PDF isn't a pure scan any more, or for the reasons of `analyzePdf()`. */
  convertPdf(id: string, keepPdf: boolean): Promise<ConvertPdfResult>;
  /** Deletes for good everything in the `.deletedBySkeudenn` folder of the organized folder, one item at a time; progress goes over `onScanProgress`, and `cancelRun()` stops it. */
  emptyDeleted(): Promise<EmptyDeletedResult>;
  /** How many folders of the organized folder `cleanFolders()` would move: those holding no book, only `.nfo` files and cover images; an error when the organization is off or its folder unreachable. */
  countOrphanFolders(): Promise<OrphanFoldersCountResult>;
  /** Moves those orphan folders to the `.deletedBySkeudenn` folder of the organized folder; progress arrives through `onScanProgress`. The folders books are added from are never touched. `cancelRun()` stops it before its next folder (`cancelled: true`). */
  cleanFolders(): Promise<CleanFoldersResult>;
  /** The folders added with `addFolders` (when watched), which `resync` walks again, in the order they were added. */
  listFolders(): Promise<string[]>;
  /** How many books the active user would no longer see after `removeFolder(folder)`. Books shown for another reason (the shared organized folder, another watched folder, added on their own…) aren't counted. */
  countFolderBooks(folder: string): Promise<number>;
  /** Forgets one of those folders (a path returned by `listFolders`); its comics stay in the database, hidden from the active user unless another rule shows them. */
  removeFolder(folder: string): Promise<void>;
  /** The library folders that have no path on this machine yet (the library was made on another one), those the active user watches and the shared organized folder: their comics are listed but their files can't be found until `relinkFolder`. */
  listUnlinkedFolders(): Promise<UnlinkedFolder[]>;
  /** Opens a native directory picker to say where an unlinked folder (an `id` returned by `listUnlinkedFolders`) is on this machine; the comics stored relative to it are found again. */
  relinkFolder(id: string): Promise<RelinkFolderResult>;
  /** How many books the active user would no longer see after `removeUnlinkedFolder(id)`, counted like `countFolderBooks`. */
  countUnlinkedFolderBooks(id: string): Promise<number>;
  /** Stops listing an unlinked folder (an `id` returned by `listUnlinkedFolders`) for the active user: nothing is deleted, its comics stay in the database, hidden from the active user unless another rule shows them, and the folder is kept (they are stored relative to it, and other users may watch it). Resolves to false when the user wasn't watching that folder. */
  removeUnlinkedFolder(id: string): Promise<boolean>;
  /** Walks the remembered folders (and the organized folder, when the organization is on) again: new comics are added (then moved or offered by the organization, a comic dropped in the organized folder being moved into place), and comics whose file no longer exists are removed from the library (with their progress, rating, tags and reading-list places; the files on disk are never touched). A folder that can't be read is skipped and counted as `unreachable`. Comics of those folders without a `.nfo` get one written from their library information (an existing one is never overwritten), counted as `nfoWritten`, and the missing cover thumbnails of those comics are extracted, counted as `coversExtracted`. Stores the date as the `lastResyncAt` setting. Reports through `onScanProgress`, each progress carrying its `step`; an error result when one is already running. A run stopped by `cancelResync` resolves with `cancelled`: what it did stays, but the date isn't stored and nothing is organized. */
  resync(): Promise<ResyncResult>;
  /** Stops the resynchronization in progress (started from any window, or at launch) between two files; false when none is running. */
  cancelResync(): Promise<boolean>;
  /** Where the resynchronization in progress is (its last progress, with its `step`), null when none runs; for a window that loads during one, such as the run started at launch. */
  resyncStatus(): Promise<ScanProgress | null>;
  /** What the library organization did with the comics of the resynchronization started at launch (moved, failed, and the move offered in `ask` mode), handed out once, to a single window; null when nothing is waiting. */
  takeStartupOrganization(): Promise<OrganizationOutcome | null>;
  /** Subscribes to the main process's `library:startup-organization` push, sent when that outcome is waiting (call `takeStartupOrganization` then); returns the unsubscribe function. */
  onStartupOrganization(listener: () => void): () => void;
  /** The books whose file the check at start-up didn't find, handed out once, to a single window; null when nothing is waiting. */
  takeMissingFiles(): Promise<MissingFiles | null>;
  /** Subscribes to the main process's `library:missing-files` push, sent when missing books are waiting (call `takeMissingFiles` then); returns the unsubscribe function. */
  onMissingFiles(listener: () => void): () => void;
  /** Removes from the library the books `ids` of the check `token` whose file is still missing; only the database and the thumbnail cache change, no file is touched. */
  removeMissingFiles(token: string, ids: string[]): Promise<RemoveMissingResult>;
  /** Subscribes to the progress of `addFolders`, `resync` (also the one started at launch, sent to every window), `organizeAll`, `analyzeCleanup`, `applyCleanup`, `convertCbr`, `countDeflate64`, `convertDeflate64`, `analyzePdf`, `convertPdf`, `emptyDeleted`, `cleanFolders`, `mergeFolder` and `removeMany`; returns the unsubscribe function. */
  onScanProgress(listener: (progress: ScanProgress) => void): () => void;
  /** Where the background measure of the books' page sizes is now (it runs after an import, a resync or the first opening of a book); resolves with the state a window that loads late missed. */
  imageScanStatus(): Promise<ImageScanProgress>;
  /** Subscribes to the progress of that background measure; returns the unsubscribe function. */
  onImageScanProgress(listener: (progress: ImageScanProgress) => void): () => void;
  /** Removes an entry from the library. The file on disk is moved, with its cover and `.nfo` sidecars, to a `.deletedBySkeudenn` folder (the organized folder's when it lives there, else beside it) so that a resynchronization doesn't add it back, unless `deleteFile` is true: it then goes to the OS trash. An `error` result means the entry is gone from the library but the file could not be moved or trashed. */
  remove(id: string, deleteFile?: boolean): Promise<RemoveEntryResult>;
  /** Removes several entries from the library, one at a time with progress over `onScanProgress`; with `deleteFiles`, their files (and the covers beside them) are also moved to the system trash, otherwise they are parked in `.deletedBySkeudenn` like `remove()` does. A file that can't be trashed is counted as failed, its entry is removed anyway. An error result when another run over the library files is in progress; `cancelRun()` stops it between two books. */
  removeMany(ids: string[], deleteFiles: boolean): Promise<RemoveEntriesResult>;
  /** Saves the last page read (0-based) of a library entry. */
  updateProgress(id: string, currentPage: number): Promise<void>;
  /** Sets the rating of a library entry: 0 (unrated) to 5. */
  updateRating(id: string, rating: number): Promise<void>;
  /** Replaces the tags of a library entry. */
  updateTags(id: string, tags: string[]): Promise<void>;
  /** Writes the given metadata fields (title, series, credits…) of a library entry; resolves with the updated entry, or null if it is gone. */
  updateMetadata(id: string, update: MetadataUpdate): Promise<LibraryEntry | null>;
  /** Writes the same metadata fields on several library entries at once (all or none); resolves with the number of entries updated (unknown ids are skipped). */
  updateMetadataMany(ids: string[], update: MetadataUpdate): Promise<number>;
  /** Cover thumbnail (first page, shrunk) of a library entry as WebP bytes, generated and cached first when missing; null if the entry is unknown or unreadable. */
  thumbnail(id: string): Promise<Uint8Array<ArrayBuffer> | null>;
  /** Replaces the cover thumbnail of a library entry with `image` (PNG, JPEG or WebP, at most 8 MiB, already cropped to the cover's 2:3 proportions by the caller); the main process shrinks it to the thumbnail size and writes it beside the comic (or in the local cache). A picture that can't be decoded comes back as an error result and leaves the current cover as it was. */
  setCover(id: string, image: Uint8Array): Promise<SetCoverResult>;
}

/** Reading lists (ordered piles of library entries), as `window.skeudenn.readingLists`. */
export interface ReadingListApi {
  /** Every reading list, in the user's order (new lists last), each with its library entry ids in reading order. */
  list(): Promise<ReadingList[]>;
  /** Creates an empty reading list; refused when the name is empty. */
  create(name: string): Promise<ReadingListResult>;
  /** Renames a reading list; refused when the name is empty. */
  rename(id: string, name: string): Promise<ReadingListResult>;
  /** Deletes a reading list; its books stay in the library. */
  remove(id: string): Promise<void>;
  /** Appends a library entry to a reading list; refused when the list already holds 50 books. */
  addEntry(id: string, libraryId: string): Promise<ReadingListResult>;
  /** Appends several library entries to a reading list, in the order given: books already in it are skipped, and once it holds 50 books the rest are left out (the result counts each case). */
  addEntries(id: string, libraryIds: string[]): Promise<ReadingListAddResult>;
  /** Takes a library entry out of a reading list. */
  removeEntry(id: string, libraryId: string): Promise<ReadingListResult>;
  /** Stores a new order for a reading list; `entryIds` must hold exactly the list's current entries. */
  reorder(id: string, entryIds: string[]): Promise<ReadingListResult>;
  /** Stores a new order for the reading lists themselves; `listIds` must hold exactly the current lists. */
  reorderLists(listIds: string[]): Promise<ReadingListOrderResult>;
}

/** The achievements the user has earned, as `window.skeudenn.achievements`. */
export interface AchievementsApi {
  /** Every achievement earned so far, with the moment it was earned. */
  list(): Promise<UnlockedAchievement[]>;
  /** Records achievements as earned (the renderer evaluates the rules); ones already earned are left as they are, an unknown id is refused. Resolves with those that are new, which `data:changed` announces too. */
  unlock(ids: AchievementId[]): Promise<UnlockedAchievement[]>;
}

/** Book information lookups in public APIs, as `window.skeudenn.metadata`. */
export interface MetadataApi {
  /** Looks a book up in the public APIs enabled in the settings (Comic Vine, Google Books), or only in those named by `query.sources`. */
  search(query: MetadataQuery): Promise<MetadataSearchResult>;
  /** Reads a book from the page at `url`, a link the user pasted (Bédéthèque album, BDfugue product or Nautiljon volume). */
  fromPage(url: string): Promise<MetadataPageResult>;
  /** Stops the lookup this window is waiting for (`search()` or `fromPage()`): its requests are aborted and the call fails. Does nothing when none is under way. */
  cancel(): Promise<void>;
  /** Saves what the user accepted in the lookup dialog: updates the library entry, rewrites the `.nfo` beside the file and makes the cover thumbnail if it has none, or replaces it with the picture at `coverUrl` (an address of the sources' cover hosts, else ignored; a picture that can't be downloaded keeps the current cover); resolves with the updated entry, or null if it is gone. */
  apply(id: string, update: MetadataUpdate, coverUrl: string | null): Promise<LibraryEntry | null>;
}

/** The user's settings, as `window.skeudenn.settings`. */
export interface SettingsApi {
  /** Every setting except the API keys, with defaults for the ones never stored. */
  getAll(): Promise<PublicSettings>;
  /** The metadata sources' API keys, kept out of `getAll()` so only the page that edits them loads them. */
  getApiKeys(): Promise<ApiKeys>;
  /** Stores one setting; the main process refuses an unknown key or a value its validator rejects. */
  set<K extends keyof AppSettings>(key: K, value: AppSettings[K]): Promise<void>;
}

/** Reading history for the statistics page, as `window.skeudenn.stats`. */
export interface StatsApi {
  /** The reading history: the dates at which books were finished and the reading time per day, oldest first. */
  get(): Promise<ReadingStats>;
  /** Adds seconds (1 to 3600) of reading time on a library entry to today; the reader reports it every few minutes while a book is open. */
  addReadingTime(libraryId: string, seconds: number): Promise<void>;
  /** The active user's reading history for the profile page: reading time per day and book, most recent first, at most 200 lines. */
  history(): Promise<ReadingHistoryEntry[]>;
  /** Deletes the active user's reading history (the time spent per book and day, hence the statistics' reading time too); books, progress and completion dates are kept. */
  clearHistory(): Promise<void>;
}

/** JSON export and import of the library and settings, and clearing the library, as `window.skeudenn.data`. */
export interface DataApi {
  /** Opens a native save dialog and writes a JSON export there; an error (full or read-only disk…) comes back as a result, not a rejection. */
  export(): Promise<ExportResult>;
  /** Opens a native file picker and merges the chosen JSON export into the local database. */
  import(): Promise<ImportResult>;
  /** Empties the library (every entry, whoever sees it, credits, people) and deletes every reading list and cover thumbnail; the comic files and the settings are left untouched. A failure comes back as an error result. */
  clearLibrary(): Promise<ClearLibraryResult>;
  /** Deletes the cover thumbnails kept in the application's cache folder (they are made again on demand); the library, the settings and the covers beside the comics are left untouched. A failure comes back as an error result. */
  clearCache(): Promise<ClearCacheResult>;
  /** Subscribes to the main process's `data:changed` push, sent after every database write (library, reading lists, settings); returns the unsubscribe function. */
  onChanged(listener: (change: DataChange) => void): () => void;
}

/**
 * The people sharing the app, as `window.skeudenn.users`. Each has a nickname and a picture (no
 * password); ratings, tags, progress, reading lists, history, achievements and most settings are
 * personal, the library and its organization are common. Edits always concern the active user.
 */
export interface UsersApi {
  /** Every user and the active one's id. */
  list(): Promise<UsersState>;
  /** Adds a user (nickname trimmed, not empty, unique ignoring case) with the default picture; it doesn't switch to them. */
  create(nickname: string): Promise<UserResult>;
  /** Makes another user the active one: everything personal, and the interface language, follow. `data:changed` announces it to every window. */
  switch(id: string): Promise<UserResult>;
  /** Changes the active user's nickname. */
  rename(nickname: string): Promise<UserResult>;
  /** Opens a native picker for the active user's picture and returns the picked file's bytes (a PNG, JPEG or WebP), for the renderer to shrink before `setAvatar()`. */
  pickAvatar(): Promise<PickAvatarResult>;
  /** Stores the active user's picture (PNG, JPEG or WebP of at most 256 KiB). */
  setAvatar(bytes: Uint8Array): Promise<UserResult>;
  /** Puts the active user's default picture back. */
  removeAvatar(): Promise<UserResult>;
  /** Deletes the active user and all their personal data (progress, ratings, tags, lists, statistics, achievements, settings); the library is untouched. Refused for the last remaining user. On success the result is the user the app switched to. */
  remove(): Promise<UserResult>;
}

/** Where the database file lives, as `window.skeudenn.database`. */
export interface DatabaseApi {
  /** Where the database file currently lives. */
  getLocation(): Promise<DatabaseLocation>;
  /** Opens a native directory picker; the new location only takes effect on the next start. */
  chooseLocation(): Promise<DatabaseLocationResult>;
  /** Points the app back at the default location; takes effect on the next start. */
  resetLocation(): Promise<DatabaseLocation>;
  /** Names the database file (`.db` is added when missing; null goes back to `skeudenn.db`); an invalid name comes back as an error result. Like the folder, it takes effect on the next start and the existing file is not renamed. */
  setFileName(fileName: string | null): Promise<DatabaseLocationResult>;
  /** Restarts the app, e.g. to open the database from its new location. */
  relaunch(): Promise<void>;
  /** The copies of the database kept beside it, most recent first, and the one waiting to be restored. */
  listBackups(): Promise<BackupList>;
  /** Makes a copy of the database now (and deletes the ones beyond the number to keep). */
  createBackup(): Promise<BackupResult>;
  /** Schedules the restoration of a copy (by its `name`): the database file is overwritten at the next start. */
  restoreBackup(name: string): Promise<RestoreBackupResult>;
  /** Cancels a restoration that has not been applied yet. */
  cancelRestore(): Promise<void>;
  /** Whether the database can be read and written; false while its file can't be reached (a share that dropped). */
  isAvailable(): Promise<boolean>;
  /** Subscribes to the database becoming unreachable (false) or reconnected (true); returns the unsubscribe function. */
  onAvailability(listener: (available: boolean) => void): () => void;
}

/**
 * Type of the `window.skeudenn` object the renderer uses to reach the main process (see
 * `src/global.d.ts`), one member per area. Each method maps to one IPC channel, listed in the
 * generated IPC reference.
 */
export interface SkeudennApi {
  /** The app itself: versions, OS languages and project links. */
  app: AppApi;
  /** Opening and reading comics. */
  comic: ComicApi;
  /** The library and its per-entry fields. */
  library: LibraryApi;
  /** Reading lists. */
  readingLists: ReadingListApi;
  /** Reading statistics. */
  stats: StatsApi;
  /** The user's settings. */
  settings: SettingsApi;
  /** JSON export and import. */
  data: DataApi;
  /** Location of the database file. */
  database: DatabaseApi;
  /** Book information lookups. */
  metadata: MetadataApi;
  /** Achievements earned. */
  achievements: AchievementsApi;
  /** The users of the app. */
  users: UsersApi;
  /** The debug mode: log files for bug reports. */
  debug: DebugApi;
}

/**
 * Listens to a main → renderer push channel and returns the function that stops listening. The
 * Electron event is dropped: the renderer only ever receives the payload.
 */
function subscribe<T = void>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// Mirror of the CHANNELS constants in main/ipc/*.ts (preload cannot import main code). The method
// descriptions live on the interfaces above, where TypeDoc and the IPC reference read them.
const api: SkeudennApi = {
  debug: {
    getState: () => ipcRenderer.invoke('debug:get-state'),
    setEnabled: (enabled) => ipcRenderer.invoke('debug:set-enabled', enabled),
    openLogsFolder: () => ipcRenderer.invoke('debug:open-logs-folder'),
    reportError: (kind, description) => ipcRenderer.invoke('debug:report-error', kind, description),
  },
  app: {
    start: () => ipcRenderer.invoke('app:start'),
    getInfo: () => ipcRenderer.invoke('app:get-info'),
    getSystemLanguages: () => ipcRenderer.invoke('app:get-system-languages'),
    openLink: (link) => ipcRenderer.invoke('app:open-link', link),
    openAuthorSearch: (provider, name) => ipcRenderer.invoke('app:open-author-search', provider, name),
    checkUpdate: () => ipcRenderer.invoke('app:check-update'),
    takeLaunchFile: () => ipcRenderer.invoke('app:take-launch-file'),
    onLaunchFile: (listener) => subscribe('app:launch-file', listener),
  },
  comic: {
    pickFile: (addToLibrary) => ipcRenderer.invoke('comic:pick-file', addToLibrary),
    open: (filePath) => ipcRenderer.invoke('comic:open', filePath),
    readPage: (id, index) => ipcRenderer.invoke('comic:read-page', id, index),
    close: (id) => ipcRenderer.invoke('comic:close', id),
  },
  library: {
    list: () => ipcRenderer.invoke('library:list'),
    addFile: () => ipcRenderer.invoke('library:add-file'),
    pickFolders: () => ipcRenderer.invoke('library:pick-folders'),
    addFolders: (token, watch) => ipcRenderer.invoke('library:add-folders', token, watch),
    pickOrganizationFolder: () => ipcRenderer.invoke('library:pick-organization-folder'),
    organize: (token) => ipcRenderer.invoke('library:organize', token),
    countUnorganized: () => ipcRenderer.invoke('library:count-unorganized'),
    organizeAll: () => ipcRenderer.invoke('library:organize-all'),
    listMergeFolders: () => ipcRenderer.invoke('library:list-merge-folders'),
    analyzeMerge: (folderId) => ipcRenderer.invoke('library:analyze-merge', folderId),
    mergeFolder: (token) => ipcRenderer.invoke('library:merge-folder', token),
    analyzeCleanup: (ids) => ipcRenderer.invoke('library:analyze-cleanup', ids),
    applyCleanup: (token, keptExtensions) => ipcRenderer.invoke('library:apply-cleanup', token, keptExtensions),
    cancelCleanup: () => ipcRenderer.invoke('library:cancel-cleanup'),
    cancelRun: () => ipcRenderer.invoke('library:cancel-run'),
    countConvertible: () => ipcRenderer.invoke('library:count-convertible'),
    convertCbr: () => ipcRenderer.invoke('library:convert-cbr'),
    countDeflate64: () => ipcRenderer.invoke('library:count-deflate64'),
    convertDeflate64: () => ipcRenderer.invoke('library:convert-deflate64'),
    pdfConversionStatus: (id) => ipcRenderer.invoke('library:pdf-conversion-status', id),
    analyzePdf: (id) => ipcRenderer.invoke('library:analyze-pdf', id),
    convertPdf: (id, keepPdf) => ipcRenderer.invoke('library:convert-pdf', id, keepPdf),
    emptyDeleted: () => ipcRenderer.invoke('library:empty-deleted'),
    countOrphanFolders: () => ipcRenderer.invoke('library:count-orphan-folders'),
    cleanFolders: () => ipcRenderer.invoke('library:clean-folders'),
    onScanProgress: (listener) => subscribe<ScanProgress>('library:scan-progress', listener),
    imageScanStatus: () => ipcRenderer.invoke('library:image-scan-status'),
    onImageScanProgress: (listener) => subscribe<ImageScanProgress>('library:image-scan-progress', listener),
    listFolders: () => ipcRenderer.invoke('library:list-folders'),
    countFolderBooks: (folder) => ipcRenderer.invoke('library:count-folder-books', folder),
    removeFolder: (folder) => ipcRenderer.invoke('library:remove-folder', folder),
    listUnlinkedFolders: () => ipcRenderer.invoke('library:list-unlinked-folders'),
    relinkFolder: (id) => ipcRenderer.invoke('library:relink-folder', id),
    countUnlinkedFolderBooks: (id) => ipcRenderer.invoke('library:count-unlinked-folder-books', id),
    removeUnlinkedFolder: (id) => ipcRenderer.invoke('library:remove-unlinked-folder', id),
    resync: () => ipcRenderer.invoke('library:resync'),
    cancelResync: () => ipcRenderer.invoke('library:cancel-resync'),
    resyncStatus: () => ipcRenderer.invoke('library:resync-status'),
    takeStartupOrganization: () => ipcRenderer.invoke('library:take-startup-organization'),
    onStartupOrganization: (listener) => subscribe('library:startup-organization', listener),
    takeMissingFiles: () => ipcRenderer.invoke('library:take-missing-files'),
    onMissingFiles: (listener) => subscribe('library:missing-files', listener),
    removeMissingFiles: (token, ids) => ipcRenderer.invoke('library:remove-missing-files', token, ids),
    remove: (id, deleteFile = false) => ipcRenderer.invoke('library:remove', id, deleteFile),
    removeMany: (ids, deleteFiles) => ipcRenderer.invoke('library:remove-many', ids, deleteFiles),
    updateProgress: (id, currentPage) => ipcRenderer.invoke('library:update-progress', id, currentPage),
    updateRating: (id, rating) => ipcRenderer.invoke('library:update-rating', id, rating),
    updateTags: (id, tags) => ipcRenderer.invoke('library:update-tags', id, tags),
    updateMetadata: (id, update) => ipcRenderer.invoke('library:update-metadata', id, update),
    updateMetadataMany: (ids, update) => ipcRenderer.invoke('library:update-metadata-many', ids, update),
    thumbnail: (id) => ipcRenderer.invoke('library:thumbnail', id),
    setCover: (id, image) => ipcRenderer.invoke('library:set-cover', id, image),
  },
  readingLists: {
    list: () => ipcRenderer.invoke('reading-lists:list'),
    create: (name) => ipcRenderer.invoke('reading-lists:create', name),
    rename: (id, name) => ipcRenderer.invoke('reading-lists:rename', id, name),
    remove: (id) => ipcRenderer.invoke('reading-lists:remove', id),
    addEntry: (id, libraryId) => ipcRenderer.invoke('reading-lists:add-entry', id, libraryId),
    addEntries: (id, libraryIds) => ipcRenderer.invoke('reading-lists:add-entries', id, libraryIds),
    removeEntry: (id, libraryId) => ipcRenderer.invoke('reading-lists:remove-entry', id, libraryId),
    reorder: (id, entryIds) => ipcRenderer.invoke('reading-lists:reorder', id, entryIds),
    reorderLists: (listIds) => ipcRenderer.invoke('reading-lists:reorder-lists', listIds),
  },
  stats: {
    get: () => ipcRenderer.invoke('stats:get'),
    addReadingTime: (libraryId, seconds) => ipcRenderer.invoke('stats:add-reading-time', libraryId, seconds),
    history: () => ipcRenderer.invoke('stats:history'),
    clearHistory: () => ipcRenderer.invoke('stats:clear-history'),
  },
  settings: {
    getAll: () => ipcRenderer.invoke('settings:get-all'),
    getApiKeys: () => ipcRenderer.invoke('settings:get-api-keys'),
    set: (key, value) => ipcRenderer.invoke('settings:set', key, value),
  },
  data: {
    export: () => ipcRenderer.invoke('data:export'),
    import: () => ipcRenderer.invoke('data:import'),
    clearLibrary: () => ipcRenderer.invoke('data:clear-library'),
    clearCache: () => ipcRenderer.invoke('data:clear-cache'),
    onChanged: (listener) => subscribe<DataChange>('data:changed', listener),
  },
  database: {
    getLocation: () => ipcRenderer.invoke('database:get-location'),
    chooseLocation: () => ipcRenderer.invoke('database:choose-location'),
    resetLocation: () => ipcRenderer.invoke('database:reset-location'),
    setFileName: (fileName) => ipcRenderer.invoke('database:set-file-name', fileName),
    relaunch: () => ipcRenderer.invoke('database:relaunch'),
    listBackups: () => ipcRenderer.invoke('database:list-backups'),
    createBackup: () => ipcRenderer.invoke('database:create-backup'),
    restoreBackup: (name) => ipcRenderer.invoke('database:restore-backup', name),
    cancelRestore: () => ipcRenderer.invoke('database:cancel-restore'),
    isAvailable: () => ipcRenderer.invoke('database:is-available'),
    onAvailability: (listener) => subscribe('database:availability', listener),
  },
  metadata: {
    search: (query) => ipcRenderer.invoke('metadata:search', query),
    fromPage: (url) => ipcRenderer.invoke('metadata:from-page', url),
    cancel: () => ipcRenderer.invoke('metadata:cancel'),
    apply: (id, update, coverUrl) => ipcRenderer.invoke('metadata:apply', id, update, coverUrl),
  },
  achievements: {
    list: () => ipcRenderer.invoke('achievements:list'),
    unlock: (ids) => ipcRenderer.invoke('achievements:unlock', ids),
  },
  users: {
    list: () => ipcRenderer.invoke('users:list'),
    create: (nickname) => ipcRenderer.invoke('users:create', nickname),
    switch: (id) => ipcRenderer.invoke('users:switch', id),
    rename: (nickname) => ipcRenderer.invoke('users:rename', nickname),
    pickAvatar: () => ipcRenderer.invoke('users:pick-avatar'),
    setAvatar: (bytes) => ipcRenderer.invoke('users:set-avatar', bytes),
    removeAvatar: () => ipcRenderer.invoke('users:remove-avatar'),
    remove: () => ipcRenderer.invoke('users:remove'),
  },
};

contextBridge.exposeInMainWorld('skeudenn', api);
