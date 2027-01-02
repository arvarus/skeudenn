// First: the thread pool's size is read when the pool is first used.
import './main/thread-pool';
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import started from 'electron-squirrel-startup';

import { applyAppMenu, isDevToolsShortcut } from './main/app-menu';
import { createBackgroundTasks } from './main/background-tasks';
import { DecoderClient } from './main/decoder/decoder-client';
import { spawnDecoderProcess } from './main/decoder/spawn-decoder';
import { createPdfJobs, createPdfRunner } from './main/pdf/pdf-runner';
import { spawnPdfProcess } from './main/pdf/spawn-pdf-process';
import { AchievementRepository } from './main/db/achievement-repository';
import { createBackup, isBackupDue } from './main/db/backup-service';
import { databaseLocation } from './main/db/database';
import { openDatabaseWithRecovery } from './main/db/database-recovery';
import { DatabaseOpenError } from './main/db/open-database';
import { recoveryDialogs } from './main/database-recovery-dialogs';
import { FolderBookVisibility } from './main/db/book-visibility';
import { LibraryFolderRepository } from './main/db/library-folder-repository';
import { PathRoots, fileRootsStore } from './main/db/path-roots';
import { LibraryRepository } from './main/db/library-repository';
import { ReadingListRepository } from './main/db/reading-list-repository';
import { StatsRepository } from './main/db/stats-repository';
import { SettingsRepository } from './main/db/settings-repository';
import { UserRepository } from './main/db/user-repository';
import { broadcastDataChange } from './main/ipc/data-changes';
import { setAppUrl } from './main/ipc/trusted-sender';
import { registerAchievementsIpc } from './main/ipc/achievements';
import { announceLaunchFile, registerAppIpc, registerStartupIpc } from './main/ipc/app';
import { registerComicIpc } from './main/ipc/comic';
import { LaunchFiles } from './main/ipc/launch-files';
import { PickedFiles } from './main/ipc/picked-files';
import { createBackupMaker, createBackupRunner } from './main/db/backup-runner';
import { describeError, logDebug, logRunResult } from './main/logging/debug-log';
import { createDebugMode, hasDebugFlag, type DebugMode } from './main/logging/debug-mode';
import { registerDebugIpc } from './main/ipc/debug';
import { broadcastDatabaseAvailability, registerDatabaseIpc, runBackup } from './main/ipc/database';
import { registerDataIpc } from './main/ipc/data';
import {
  announceMissingFiles,
  announceStartupOrganization,
  broadcastImageScanProgress,
  broadcastScanProgress,
  registerLibraryIpc,
} from './main/ipc/library';
import { StartupOrganization } from './main/ipc/startup-organization';
import { registerMetadataIpc } from './main/ipc/metadata';
import { registerReadingListIpc } from './main/ipc/reading-lists';
import { registerStatsIpc } from './main/ipc/stats';
import { registerSettingsIpc } from './main/ipc/settings';
import { registerUserIpc } from './main/ipc/users';
import { applyMainLanguage, onMainLanguageApplied } from './main/language';
import { errorText } from './shared/errors';
import { currentLanguage, t } from './shared/i18n';
import { comicPathFromArgv } from './main/launch-files';
import { createPageLoadGuard, type PageLoadGuard } from './main/page-load';
import { createStepRunner, StartupCancelled, type StepRunner } from './main/startup-steps';
import { isPermissionAllowed } from './main/permissions';
import { windowTitle } from './main/window-title';
import { isOnlineOnly } from './main/services/cloud-files';
import { createImageStatsScanner } from './main/services/image-stats-scanner';
import { completeNfo } from './main/services/nfo';
import { createCbrConverter } from './main/services/cbr-conversion';
import { createDeflate64Converter } from './main/services/deflate64-conversion';
import { createPdfConverter } from './main/services/pdf-conversion';
import { createFolderCleaner } from './main/services/folder-cleanup';
import { createFolderMerger } from './main/services/folder-merge';
import { createLibraryCleaner } from './main/services/library-cleanup';
import { createLibraryOrganizer, createResynchronizer } from './main/services/library-organization';
import { createLibraryRemover } from './main/services/library-removal';
import { createMissingFilesCheck } from './main/services/missing-files';

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

// One instance at a time: a second one would open the same database file and its decoder process on
// the same library. Launching the app again brings the running window forward instead.
const isFirstInstance = app.requestSingleInstanceLock();
if (!isFirstInstance) {
  app.quit();
}

// What main.ts prints to the console, kept in the debug log too.
const logLine = (message: string) => {
  console.log(message);
  logDebug('info', 'main', message);
};

// Read before anything else, so that the whole start-up is recorded. A refused second launch writes nothing.
let debugMode: DebugMode | undefined;
if (isFirstInstance && !started) {
  debugMode = createDebugMode({
    userData: app.getPath('userData'),
    forced: hasDebugFlag(process.argv),
    homes: [os.homedir(), app.getPath('home'), process.env.HOME, process.env.USERPROFILE],
    platform: process.platform,
    header: () => [
      `Skeudenn ${app.getVersion()} (Electron ${process.versions.electron}, Chromium ${process.versions.chrome}, Node.js ${process.versions.node})`,
      `${os.type()} ${os.release()} ${process.platform} ${process.arch}`,
      // Before the app is ready the languages aren't known: they are logged once they are.
      ...(app.isReady() ? [`language: ${currentLanguage()}; system: ${app.getPreferredSystemLanguages().join(', ')}`] : []),
    ],
  });
  // Observers only: neither changes what Electron does nor what the console shows.
  process.on('uncaughtExceptionMonitor', (error) => logDebug('error', 'main', `uncaught exception: ${describeError(error)}`));
  process.on('warning', (warning) => logDebug('warn', 'main', describeError(warning)));
  app.on('render-process-gone', (_event, _contents, { reason, exitCode }) =>
    logDebug('error', 'renderer', `process gone: ${reason} (exit code ${exitCode})`),
  );
  app.on('child-process-gone', (_event, { type, name, serviceName, reason, exitCode }) =>
    logDebug(reason === 'clean-exit' || reason === 'killed' ? 'info' : 'error', 'main', `child process gone: ${name ?? serviceName ?? type}, ${reason} (exit code ${exitCode})`),
  );
  app.on('will-quit', () => logDebug('info', 'main', 'quitting'));
}

// macOS hands the file of a double click over `open-file`, possibly before the app is ready (a cold
// start): those paths wait here until `offerLaunchFile` exists.
let offerLaunchFile: ((filePath: string) => void) | null = null;
const earlyLaunchFiles: string[] = [];
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  if (offerLaunchFile) offerLaunchFile(filePath);
  else earlyLaunchFiles.push(filePath);
});

// Development mode (`npm run dev`, see forge.config.ts): only there are DevTools opened.
const isDevMode = !app.isPackaged && process.env.SKEUDENN_DEV === '1';

// The window icon (taskbar and title bar on Linux; Windows and macOS take the executable's own).
// Packaged, the PNG is copied next to the app by `extraResource` (forge.config.ts).
const windowIcon = app.isPackaged
  ? path.join(process.resourcesPath, 'icon.png')
  : path.join(app.getAppPath(), 'assets', 'icon.png');

// What watches the load of each window's page (see page-load.ts).
const pageGuards = new WeakMap<Electron.WebContents, PageLoadGuard>();

const createWindow = () => {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: windowTitle(app.getVersion()),
    icon: windowIcon,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // The window only ever shows the app itself: no navigation away from it (a dropped file or a
  // clicked link would replace the UI, and a page loaded there could reach `window.skeudenn`),
  // and no new window. Links go through `app:open-link` instead.
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow.webContents.getURL()) {
      event.preventDefault();
    }
  });
  // A redirect is a navigation too: the app's page never legitimately redirects.
  mainWindow.webContents.on('will-redirect', (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // The page's <title> (index.html) would replace the title above once it loads: keep the version in it.
  mainWindow.on('page-title-updated', (event) => event.preventDefault());

  // A load can fail, or be lost without a word (ADR 0037): it is tried again a few times, then the app says so.
  // `loadFile()`/`loadURL()` from here don't go through `will-navigate`: the lock-down above is unchanged.
  const guard = createPageLoadGuard({
    load: () => {
      const loading = MAIN_WINDOW_VITE_DEV_SERVER_URL
        ? mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
        : mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
      // Failures come back as `did-fail-load` too.
      loading.catch(() => undefined);
    },
    onGiveUp: () => {
      dialog.showErrorBox(t('errors:startup.title'), t('errors:startup.pageFailed'));
      app.quit();
    },
    log: logLine,
  });
  pageGuards.set(mainWindow.webContents, guard);
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) =>
    guard.failed(errorCode, isMainFrame),
  );
  mainWindow.on('closed', () => guard.dispose());
  mainWindow.on('unresponsive', () => logDebug('warn', 'renderer', 'window unresponsive'));
  mainWindow.webContents.on('preload-error', (_event, _preload, error) =>
    logDebug('error', 'renderer', `preload failed: ${describeError(error)}`),
  );
  guard.start();

  if (isDevMode) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
    // On macOS the menu has the shortcut; Windows and Linux have no menu to carry it.
    if (process.platform !== 'darwin') {
      mainWindow.webContents.on('before-input-event', (event, input) => {
        if (!isDevToolsShortcut(input)) return;
        event.preventDefault();
        mainWindow.webContents.toggleDevTools();
      });
    }
  }
};

app.whenReady().then(() => {
  if (!isFirstInstance) return;
  // Electron grants every permission request by default: only what the page uses is (see permissions.ts).
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) =>
    callback(isPermissionAllowed(permission)),
  );
  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => isPermissionAllowed(permission));
  // Only the application's own page may call the IPC handlers.
  setAppUrl(
    MAIN_WINDOW_VITE_DEV_SERVER_URL ??
      pathToFileURL(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)).href,
  );
  // The menu and the messages in the system's language until the database says which one the user chose.
  onMainLanguageApplied(() => applyAppMenu(isDevMode));
  applyMainLanguage('system');
  logDebug('info', 'main', `language: ${currentLanguage()}; system: ${app.getPreferredSystemLanguages().join(', ')}`);
  if (debugMode) registerDebugIpc(debugMode);

  // The comics the OS asks to open are opened by token, like those picked in the reader's dialog.
  const pickedFiles = new PickedFiles();
  const launchFiles = new LaunchFiles(pickedFiles, announceLaunchFile);
  registerAppIpc(launchFiles);
  app.on('second-instance', (_event, argv, workingDirectory) => {
    // A second launch is refused: its `--debug` turns the logs on in the running one.
    if (hasDebugFlag(argv)) debugMode?.force();
    const launched = comicPathFromArgv(argv, workingDirectory);
    if (launched) launchFiles.offer(launched);
    const [window] = BrowserWindow.getAllWindows();
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.focus();
  });
  // The file this launch was started with (before the window, whose renderer takes it when it starts).
  const launched = comicPathFromArgv(process.argv, process.cwd());
  if (launched) launchFiles.offer(launched);
  offerLaunchFile = (filePath) => launchFiles.offer(filePath);
  for (const filePath of earlyLaunchFiles.splice(0)) launchFiles.offer(filePath);

  let quitting = false;
  app.on('will-quit', () => {
    quitting = true;
  });
  // The start-up work is synchronous and, with a large database on a slow disk, long: it waits for the page
  // to be on screen (its static spinner), so it can't get the load lost (ADR 0037).
  const step = createStepRunner({
    now: () => performance.now(),
    log: logLine,
    pause: () => new Promise((resolve) => setTimeout(resolve, 0)),
    isCancelled: () => quitting,
  });
  let startup: Promise<void> | undefined;
  registerStartupIpc((sender) => {
    pageGuards.get(sender)?.loaded();
    startup ??= runStartup(step, pickedFiles, sender, () => quitting).catch((error: unknown) => {
      if (error instanceof StartupCancelled) return;
      // Only the kind of error is logged: a message may name the user's files.
      console.log(`[startup] failed: ${error instanceof Error ? error.name : typeof error}`);
      logDebug('error', 'main', `[startup] failed: ${describeError(error)}`);
      dialog.showErrorBox(t('errors:startup.title'), t('errors:startup.failed', { message: errorText(error) }));
      app.quit();
    });
    return startup;
  });

  createWindow();
});

/**
 * Opens the database and registers the handlers of every channel that needs it, then starts the background
 * tasks. Run once, when the first page asks (`app:start`): the order matters, since nothing may write to the
 * library (an IPC call, a resynchronization) before the stored paths are put in order.
 */
async function runStartup(
  step: StepRunner,
  pickedFiles: PickedFiles,
  sender: Electron.WebContents,
  quitting: () => boolean,
): Promise<void> {
  // A database that can't be reached doesn't end the app: the user is asked what to do (ADR 0044).
  const db = await openDatabaseWithRecovery({
    userDataDir: app.getPath('userData'),
    dialogs: recoveryDialogs(BrowserWindow.fromWebContents(sender)),
    run: (attempt) =>
      step('open database', () => {
        try {
          return attempt();
        } catch (error) {
          // The path stays out of the console, as for every start-up failure.
          if (error instanceof DatabaseOpenError) logDebug('warn', 'main', `could not open the database: ${describeError(error)}`);
          throw error;
        }
      }),
  });
  if (!db) {
    app.quit();
    throw new StartupCancelled();
  }
  const tasks = createBackgroundTasks();
  // Several people share the library; what is personal (ratings, tags, progress, lists, history,
  // achievements, settings) is read and written for the user the app is currently switched to.
  const userRepo = new UserRepository(db);
  const activeUser = () => userRepo.activeId();
  // The books are stored relative to their library folder; where each folder is lives on this machine only.
  const pathRoots = new PathRoots(fileRootsStore(path.join(app.getPath('userData'), 'library-roots.json')));
  // Which books each user sees (ADR 0045), the same rule for the library, the lists and the statistics.
  const visibility = new FolderBookVisibility(db, pathRoots);
  const libraryRepo = new LibraryRepository(db, activeUser, pathRoots, visibility);
  const folderRepo = new LibraryFolderRepository(db, pathRoots, activeUser);
  // Folders already on this machine (a database from before the roots, or the same layout elsewhere), then
  // the books under them made relative.
  await step('link library folders', () => folderRepo.syncRoots());
  // Merging two entries of one file can't be undone: a copy first, and no merge without one (the next start tries again).
  await step('put the library paths in order', () => {
    try {
      libraryRepo.adoptRoots(() => createBackup(db, databaseLocation().directory));
    } catch (error) {
      console.error('Could not put the library paths in order:', error);
      logDebug('error', 'main', `could not put the library paths in order: ${describeError(error)}`);
    }
  });
  const settingsRepo = new SettingsRepository(db, activeUser, folderRepo);
  const settings = await step('read settings', () => settingsRepo.getAll());
  const readingListRepo = new ReadingListRepository(db, activeUser, visibility);
  const achievementRepo = new AchievementRepository(db, activeUser);
  const statsRepo = new StatsRepository(db, activeUser, visibility);
  // Archives and covers are decoded in their own process: a booby-trapped file can only take that one down.
  // The thumbnails are a cache, so they stay in userData even when the database lives elsewhere.
  const decoder = new DecoderClient(spawnDecoderProcess, path.join(app.getPath('userData'), 'thumbnails'));
  onMainLanguageApplied((language) => decoder.setLanguage(language));
  decoder.setSidecarCovers(settings.librarySidecarCovers);
  // Before anything can show a dialog or return an error message.
  applyMainLanguage(settings.language);

  // Measures the pages of the books (average width and height) in the background, one book at a time.
  const imageScanner = createImageStatsScanner(libraryRepo, {
    measure: (filePath) => decoder.measure(filePath),
    isOnlineOnly,
    isDatabaseReachable: () => db.isReachable(),
    onProgress: broadcastImageScanProgress,
    // Every book is measured, but a window is only told of those its user sees.
    onUpdated: (entries) =>
      broadcastDataChange({ scope: 'library', upserted: entries.filter((entry) => libraryRepo.isVisible(entry.id)) }),
    // The page sizes complete the facts a `.nfo` records, so that the next scan needn't open the book.
    onMeasured: async (entry) => {
      if (settingsRepo.getAll().libraryWriteNfo) await completeNfo(entry);
    },
  });
  // Moves the added books into the organized folder, when the setting asks for it.
  const organizer = createLibraryOrganizer(libraryRepo, settingsRepo, decoder, broadcastDataChange);
  const resynchronizer = createResynchronizer(
    libraryRepo,
    folderRepo,
    settingsRepo,
    decoder,
    broadcastDataChange,
    imageScanner,
    organizer,
    activeUser,
  );
  const cbrConverter = createCbrConverter(libraryRepo, settingsRepo, decoder, broadcastDataChange, organizer.lock);
  const startupOrganization = new StartupOrganization(announceStartupOrganization);
  const missingFiles = createMissingFilesCheck({
    repo: libraryRepo,
    decoder,
    notify: broadcastDataChange,
    lock: organizer.lock,
    announce: announceMissingFiles,
  });
  // The copies of the database are made in a worker thread (backup-worker.cjs, next to this bundle), not here.
  const makeBackup = createBackupMaker(
    createBackupRunner((job) => new Worker(path.join(__dirname, 'backup-worker.cjs'), { workerData: job })),
    db,
  );
  registerLibraryIpc({
    repo: libraryRepo,
    folders: folderRepo,
    resynchronizer,
    settingsRepo,
    decoder,
    notify: broadcastDataChange,
    imageScanner,
    organizer,
    merger: createFolderMerger({
      repo: libraryRepo,
      folders: folderRepo,
      settings: settingsRepo,
      decoder,
      notify: broadcastDataChange,
      lock: organizer.lock,
      backup: () => runBackup(makeBackup, settingsRepo, broadcastDataChange),
      // Not in a transaction: every batch is committed by then, and the run holds the lock.
      compact: () => db.exec('VACUUM'),
    }),
    cleaner: createLibraryCleaner(libraryRepo, decoder, broadcastDataChange, organizer.lock),
    converter: cbrConverter,
    deflate64: createDeflate64Converter(libraryRepo, decoder, broadcastDataChange, organizer.lock),
    // The PDF is read in a process of its own per run (pdf-process.cjs, ADR 0035), not by the decoder: a booby-trapped file can only end that run.
    pdfConverter: createPdfConverter(libraryRepo, settingsRepo, decoder, createPdfJobs(createPdfRunner(spawnPdfProcess)), broadcastDataChange, organizer.lock),
    folderCleaner: createFolderCleaner(settingsRepo, organizer.lock),
    remover: createLibraryRemover(libraryRepo, settingsRepo, decoder, broadcastDataChange, organizer.lock, {
      trash: (filePath) => shell.trashItem(filePath),
    }),
    activeUser,
    startupOrganization,
    missingFiles,
  });
  registerReadingListIpc(readingListRepo, broadcastDataChange);
  registerStatsIpc(statsRepo);
  registerSettingsIpc(settingsRepo, broadcastDataChange, decoder);
  registerUserIpc(userRepo, settingsRepo, broadcastDataChange);
  registerDataIpc({
    db,
    libraryRepo,
    settingsRepo,
    readingListRepo,
    decoder,
    notify: broadcastDataChange,
    imageScanner,
    lock: organizer.lock,
  });
  registerComicIpc(libraryRepo, settingsRepo, decoder, broadcastDataChange, imageScanner, pickedFiles);
  registerDatabaseIpc(makeBackup, settingsRepo, broadcastDataChange, () => db.isAvailable());
  // A database on a share that dropped (ADR 0042): the windows say so, and once it is back they reload what
  // they show, since a write may have failed meanwhile, and the tasks it stopped run again.
  db.onChange((event) => {
    broadcastDatabaseAvailability(event === 'reconnected');
    if (event !== 'reconnected') return;
    for (const scope of ['library', 'readingLists', 'settings', 'users'] as const) broadcastDataChange({ scope });
    tasks.retry();
    void imageScanner.kick();
  });
  registerMetadataIpc(settingsRepo, libraryRepo, decoder, broadcastDataChange);
  registerAchievementsIpc(achievementRepo, broadcastDataChange);

  app.on('will-quit', () => {
    missingFiles.dispose();
    decoder.dispose();
    db.close();
  });

  // The page's calls are answered from here on; the rest waits for its own turn, so they go first.
  void runBackgroundTasks();

  async function runBackgroundTasks(): Promise<void> {
    // Leftovers of another database (its location changed) or of a crash between two writes. Only the paths
    // are read; the decoder process starts here, after the long steps.
    await tasks.run('pruning the thumbnails', async () => {
      const paths = await step('list the library files', () => libraryRepo.paths());
      void decoder.pruneThumbnails(paths).catch(() => undefined);
    });
    // The task above swallows everything: nothing more is started while the app quits.
    if (quitting()) return;

    // Scheduled copies of the database: checked at start-up, then every hour for sessions that stay open.
    const backupIfDue = () =>
      tasks.run('scheduled backup', () => {
        const { backupIntervalDays, lastBackupAt } = settingsRepo.getAll();
        if (isBackupDue(lastBackupAt, backupIntervalDays)) {
          void runBackup(makeBackup, settingsRepo, broadcastDataChange).then((result) => logRunResult('scheduled backup', result));
        }
      });
    void backupIfDue();
    const backupTimer = setInterval(() => void backupIfDue(), 60 * 60 * 1000);
    backupTimer.unref();
    app.on('will-quit', () => clearInterval(backupTimer));

    // The automatic emptying of `.deletedBySkeudenn` (the active user's setting), at start-up then every hour.
    const emptyTrashIfDue = () =>
      tasks.run('automatic emptying', async () => {
        const { trashAutoEmpty, trashRetentionDays } = settingsRepo.getAll();
        if (!trashAutoEmpty) return;
        const result = await cbrConverter.emptyDeletedOlderThan(trashRetentionDays);
        if (result) logRunResult('automatic emptying of .deletedBySkeudenn', result);
      });
    void emptyTrashIfDue();
    const trashTimer = setInterval(() => void emptyTrashIfDue(), 60 * 60 * 1000);
    trashTimer.unref();
    app.on('will-quit', () => clearInterval(trashTimer));

    // In the background: the library is usable meanwhile, and its views update as the walk goes. Every window
    // shows it (sidebar, Paramètres › Organisation) and may stop it; one still loading asks `library:resync-status`.
    // No window awaits its result: what the organization did (or offers to move) waits for the sidebar to take it.
    // It removes nothing (ADR 0039): the missing files are offered to the user below.
    await tasks.run('start-up resynchronization and check for missing files', () => {
      const { resyncOnStartup, checkMissingFilesOnStartup } = settingsRepo.getAll();
      if (resyncOnStartup) {
        void tasks.run('start-up resynchronization', async () => {
          const result = await resynchronizer.run(broadcastScanProgress, {
            removeMissing: false,
            // For the check below, which is waiting for the lock by then (ignored when it is turned off).
            onWalked: (files) => missingFiles.useWalk(files),
          });
          logRunResult('start-up resynchronization', result);
          if (result.status === 'ok') startupOrganization.offer(result.organization);
        });
      }
      // After the resynchronization above, which holds the lock from this point until its organization is done.
      if (checkMissingFilesOnStartup) {
        void tasks.run('check for missing files', () => missingFiles.check());
      }
    });
    // Books left unmeasured by an earlier session (or a database from before the measure existed).
    void imageScanner.kick();
  }
}

// Quit when all windows are closed, except on macOS where apps stay active
// until the user quits explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// On macOS, re-create a window when the dock icon is clicked and no window is open.
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
