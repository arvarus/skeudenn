// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { appRuns } from '@/lib/app-runs';
import { i18n } from '@/shared/i18n';
import type { ConvertDeflate64Result, Deflate64CountResult, OrganizeResult, ResyncResult } from '@/shared/library';
import { deferred, scanProgressChannel } from '@/test/runs';
import { renderWithSkeudenn, type FakeSkeudenn } from '@/test/skeudenn';
import { Deflate64Dialog } from './deflate64-dialog';
import { MergeFolderDialog } from './merge-folder-dialog';
import { ResyncDialog } from './resync-dialog';
import { EmptyDeletedDialog, OrganizeAllDialog } from './simple-run-dialogs';

afterEach(cleanup);

/** Renders `dialog` with `library` faked and a progress channel the test pushes through. */
function open(dialog: React.ReactElement, library: FakeSkeudenn['library'] = {}, settings: FakeSkeudenn['settings'] = {}) {
  const channel = scanProgressChannel();
  renderWithSkeudenn(dialog, {
    library: { onScanProgress: channel.onScanProgress, ...library },
    settings: { getAll: vi.fn(async () => ({})) as never, ...settings },
  });
  return channel;
}

describe('OrganizeAllDialog (one step)', () => {
  it('counts on opening, runs on "Déplacer" with its progress, and reports a stopped run', async () => {
    const pending = deferred<OrganizeResult>();
    const organizeAll = vi.fn(() => pending.promise);
    const cancelRun = vi.fn(async () => true);
    const { push } = open(<OrganizeAllDialog onClose={vi.fn()} />, {
      countUnorganized: vi.fn(async () => ({ status: 'ok' as const, count: 3, folder: '/organized' })),
      organizeAll,
      cancelRun,
    });

    expect(await screen.findByText(/Les 3 BD pas encore rangées seront déplacées dans \/organized/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Déplacer' }));
    expect(organizeAll).toHaveBeenCalledTimes(1);
    push({ phase: 'importing', processed: 1, total: 3, currentFile: '/lib/Tintin.cbz' });
    expect(screen.getByText(/1 \/ 3 · Tintin\.cbz/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
    expect(cancelRun).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ status: 'ok', moved: 1, failed: 1, cancelled: true }));
    expect(screen.getByText(/Arrêté avant la fin/)).toBeTruthy();
    expect(screen.getByText('1 BD déplacée')).toBeTruthy();
    expect(screen.getByText(/n'a pas pu être déplacée/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Déplacer' })).toBeNull();
  });

  it('offers nothing to start when every comic is in its place', async () => {
    open(<OrganizeAllDialog onClose={vi.fn()} />, {
      countUnorganized: vi.fn(async () => ({ status: 'ok' as const, count: 0, folder: '/organized' })),
    });
    expect(await screen.findByText('Toutes les BD sont déjà rangées.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Déplacer' })).toBeNull();
  });

  it('shows a refusal of the count and of the run', async () => {
    open(<OrganizeAllDialog onClose={vi.fn()} />, {
      countUnorganized: vi.fn(async () => ({ status: 'ok' as const, count: 2, folder: '/organized' })),
      organizeAll: vi.fn(async () => ({ status: 'error' as const, message: 'Une resynchronisation est en cours.' })),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Déplacer' }));
    expect(await screen.findByText('Une resynchronisation est en cours.')).toBeTruthy();
    // It can be started again once the other run is over.
    expect(screen.getByRole('button', { name: 'Déplacer' })).toBeTruthy();
  });
});

describe('EmptyDeletedDialog', () => {
  it('warns that the deletion is for good before it starts', async () => {
    open(<EmptyDeletedDialog onClose={vi.fn()} />, {
      countConvertible: vi.fn(async () => ({ status: 'ok' as const, count: 0, folder: '/o', deletedFiles: 2, deletedBytes: 2048 })),
    });
    expect(await screen.findByText(/2 éléments .* supprimés définitivement : cette action est irréversible/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Supprimer' })).toBeTruthy();
  });
});

describe('Deflate64Dialog (two steps)', () => {
  it('checks, says how many were found, then converts and reports', async () => {
    const check = deferred<Deflate64CountResult>();
    const conversion = deferred<ConvertDeflate64Result>();
    const { push } = open(<Deflate64Dialog onClose={vi.fn()} />, {
      countDeflate64: vi.fn(() => check.promise),
      convertDeflate64: vi.fn(() => conversion.promise),
    });

    fireEvent.click(screen.getByRole('button', { name: 'Vérifier' }));
    expect(screen.getByText('Vérification des CBZ…')).toBeTruthy();
    push({ phase: 'importing', processed: 5, total: 10, currentFile: '/lib/a.cbz' });
    expect(screen.getByText(/5 \/ 10/)).toBeTruthy();
    await act(async () => check.resolve({ status: 'ok', count: 2 }));
    expect(screen.getByText(/2 CBZ utilisent la compression Deflate64/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Convertir' }));
    expect(screen.getByText('Conversion…')).toBeTruthy();
    await act(async () => conversion.resolve({ status: 'ok', converted: 2, failed: 0, cancelled: false }));
    expect(screen.getByText('2 CBZ convertis')).toBeTruthy();
    expect(screen.queryByText(/Arrêté avant la fin/)).toBeNull();
  });

  it('offers nothing to convert after a stopped check', async () => {
    const check = deferred<Deflate64CountResult>();
    open(<Deflate64Dialog onClose={vi.fn()} />, {
      countDeflate64: vi.fn(() => check.promise),
      cancelRun: vi.fn(async () => {
        check.resolve({ status: 'cancelled' });
        return true;
      }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Vérifier' }));
    fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
    expect(await screen.findByText(/Arrêté avant la fin/)).toBeTruthy();
    expect(screen.getByText(/Rien n’a été modifié/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Convertir' })).toBeNull();
  });
});

describe('ResyncDialog', () => {
  const step = { index: 2, count: 4, name: 'scan' as const, folder: '/lib/Comics' };

  it('runs a resynchronization with its steps, stops it through cancelResync and lists the failures', async () => {
    const pending = deferred<ResyncResult>();
    const cancelResync = vi.fn(async () => true);
    const { push } = open(<ResyncDialog onClose={vi.fn()} />, {
      resyncStatus: vi.fn(async () => null),
      resync: vi.fn(() => pending.promise),
      cancelResync,
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Démarrer' }));
    push({ phase: 'scanning', processed: 0, total: 0, currentFile: '/lib/Comics/a.cbz', step });
    expect(screen.getByText(/Étape 2\/4/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
    expect(cancelResync).toHaveBeenCalledTimes(1);

    await act(async () =>
      pending.resolve({
        status: 'ok',
        added: 2,
        removed: 1,
        failed: 1,
        failures: [{ path: '/lib/Comics/bad.cbz', reason: 'Archive illisible' }],
        unreachable: 0,
        nfoWritten: 0,
        coversExtracted: 0,
        finishedAt: '2026-01-01T00:00:00.000Z',
        cancelled: true,
        organization: { moved: 0, failed: 0, pending: null },
      }),
    );
    expect(screen.getByText(/Arrêté avant la fin/)).toBeTruthy();
    expect(screen.getByText(/2 ajoutée\(s\) · 1 retirée\(s\)/)).toBeTruthy();
    expect(screen.getByText('1 illisible(s)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Afficher le détail/ }));
    expect(screen.getByText('/lib/Comics/bad.cbz')).toBeTruthy();
  });

  it('follows a resynchronization already running when it opens, until it is over', async () => {
    let running = true;
    const resync = vi.fn();
    const { push } = open(<ResyncDialog onClose={vi.fn()} />, {
      resyncStatus: vi.fn(async () => (running ? { phase: 'scanning' as const, processed: 0, total: 0, currentFile: '', step } : null)),
      resync,
    });

    expect(await screen.findByText(/Étape 2\/4/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /Arrêter/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Démarrer' })).toBeNull();

    running = false;
    push({ phase: 'done', processed: 0, total: 0, currentFile: '', step: { ...step, index: 4 } });
    await waitFor(() => expect(screen.getByText('La resynchronisation est terminée.')).toBeTruthy());
    expect(resync).not.toHaveBeenCalled();
  });
});

describe('a run sent to the background', () => {
  const wrap = (ui: React.ReactElement) => <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>;

  it('keeps going without its dialog, is followed by the store, and shows its report when the dialog comes back', async () => {
    const pending = deferred<OrganizeResult>();
    const countUnorganized = vi.fn(async () => ({ status: 'ok' as const, count: 3, folder: '/organized' }));
    const onClose = vi.fn();
    const channel = scanProgressChannel();
    const dialog = <OrganizeAllDialog onClose={onClose} />;
    const view = renderWithSkeudenn(dialog, {
      library: { onScanProgress: channel.onScanProgress, countUnorganized, organizeAll: vi.fn(() => pending.promise) },
      settings: { getAll: vi.fn(async () => ({})) as never },
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Déplacer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Exécuter en arrière-plan' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    // The page closes the dialog; the run is still the store's.
    view.rerender(wrap(<></>));
    channel.push({ phase: 'importing', processed: 2, total: 3, currentFile: '/lib/Tintin.cbz' });
    expect(appRuns.getSession()).toMatchObject({ action: 'organizeAll', step: { label: expect.any(String), progress: { processed: 2 } } });
    expect(appRuns.getSession()?.outcome).toBeNull();

    await act(async () => pending.resolve({ status: 'ok', moved: 3, failed: 0, cancelled: false }));
    expect(appRuns.getSession()).toMatchObject({ step: null, outcome: { status: 'done', message: '3 BD déplacées' } });

    // Reopened from the sidebar: no new count, straight to the report.
    expect(appRuns.reopen()).toBe(true);
    view.rerender(wrap(dialog));
    expect(screen.getByText('3 BD déplacées')).toBeTruthy();
    expect(countUnorganized).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Déplacer' })).toBeNull();
  });

  it('reopens on the running step, with its live progress and its stop', async () => {
    const pending = deferred<OrganizeResult>();
    const cancelRun = vi.fn(async () => true);
    const channel = scanProgressChannel();
    const dialog = <OrganizeAllDialog onClose={vi.fn()} />;
    const view = renderWithSkeudenn(dialog, {
      library: {
        onScanProgress: channel.onScanProgress,
        countUnorganized: vi.fn(async () => ({ status: 'ok' as const, count: 3, folder: '/organized' })),
        organizeAll: vi.fn(() => pending.promise),
        cancelRun,
      },
      settings: { getAll: vi.fn(async () => ({})) as never },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Déplacer' }));
    view.rerender(wrap(<></>));
    view.rerender(wrap(dialog));

    channel.push({ phase: 'importing', processed: 1, total: 3, currentFile: '/lib/Spirou.cbz' });
    expect(screen.getByText(/1 \/ 3 · Spirou\.cbz/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
    expect(cancelRun).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve({ status: 'ok', moved: 1, failed: 0, cancelled: true }));
    expect(screen.getByText(/Arrêté avant la fin/)).toBeTruthy();
    // The dialog was there when it ended: nothing is left for the sidebar.
    expect(appRuns.getSession()?.outcome).toBeNull();
  });

  it('leaves a chained action ready for review, and reopens on its next step', async () => {
    const check = deferred<Deflate64CountResult>();
    const dialog = <Deflate64Dialog onClose={vi.fn()} />;
    const view = renderWithSkeudenn(dialog, { library: { countDeflate64: vi.fn(() => check.promise) } });
    fireEvent.click(screen.getByRole('button', { name: 'Vérifier' }));
    view.rerender(wrap(<></>));

    await act(async () => check.resolve({ status: 'ok', count: 2 }));
    expect(appRuns.getSession()?.outcome).toMatchObject({ status: 'review', message: expect.stringContaining('2 CBZ') });

    appRuns.reopen();
    view.rerender(wrap(dialog));
    expect(screen.getByText(/2 CBZ utilisent la compression Deflate64/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Convertir' })).toBeTruthy();
  });

  it('offers to move the comics added by a resynchronization when its dialog comes back on the report', async () => {
    const pending = deferred<ResyncResult>();
    const organize = vi.fn(async () => ({ status: 'ok' as const, moved: 2, failed: 0, cancelled: false }));
    const dialog = <ResyncDialog onClose={vi.fn()} />;
    const view = renderWithSkeudenn(dialog, {
      library: { resyncStatus: vi.fn(async () => null), resync: vi.fn(() => pending.promise), organize },
      settings: { getAll: vi.fn(async () => ({})) as never },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Démarrer' }));
    view.rerender(wrap(<></>));

    await act(async () =>
      pending.resolve({
        status: 'ok',
        added: 2,
        removed: 0,
        failed: 0,
        failures: [],
        unreachable: 0,
        nfoWritten: 0,
        coversExtracted: 0,
        finishedAt: '2026-01-01T00:00:00.000Z',
        cancelled: false,
        organization: { moved: 0, failed: 0, pending: { token: 'abc', count: 2, folder: '/organized' } },
      }),
    );
    expect(appRuns.getSession()?.outcome).toMatchObject({ status: 'done', message: '2 ajoutée(s) · 0 retirée(s)' });
    expect(screen.queryByText('Organiser ces BD ?')).toBeNull();

    appRuns.reopen();
    view.rerender(wrap(dialog));
    expect(await screen.findByText('Organiser ces BD ?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Déplacer' }));
    await waitFor(() => expect(organize).toHaveBeenCalledWith('abc'));
    expect(await screen.findByText(/2 déplacées dans le dossier organisé/)).toBeTruthy();
  });
});

describe('MergeFolderDialog', () => {
  it('analyzes the chosen folder, then merges what was analyzed and reports', async () => {
    const analyzeMerge = vi.fn(async () => ({ status: 'ok' as const, token: 't1', matched: 2, unmatched: 1, ambiguous: 0, missing: 1 }));
    const mergeFolder = vi.fn(async () => ({
      status: 'ok' as const,
      merged: 2,
      remaining: 1,
      unwatched: true,
      stillWalked: false,
      compactionFailed: false,
      cancelled: false,
    }));
    open(<MergeFolderDialog onClose={vi.fn()} />, {
      listMergeFolders: vi.fn(async () => ({ status: 'ok' as const, folders: [{ id: 'f1', path: '/old', books: 3 }] })),
      analyzeMerge,
      mergeFolder,
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Analyser' }));
    expect(analyzeMerge).toHaveBeenCalledWith('f1');
    expect(await screen.findByText(/2 livres ont une seule copie/)).toBeTruthy();
    expect(screen.getByText(/1 livre n’a pas de copie/)).toBeTruthy();
    expect(screen.getByText(/La copie de 1 livre n’a plus de fichier/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fusionner' }));
    expect(mergeFolder).toHaveBeenCalledWith('t1');
    expect(await screen.findByText('2 livres fusionnés')).toBeTruthy();
    expect(screen.getByText(/1 livre reste dans l’ancien dossier/)).toBeTruthy();
  });

  it('shows why the folders can’t be listed', async () => {
    open(<MergeFolderDialog onClose={vi.fn()} />, {
      listMergeFolders: vi.fn(async () => ({ status: 'error' as const, message: 'Organisation désactivée.' })),
    });
    expect(await screen.findByText('Organisation désactivée.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Analyser' })).toBeNull();
  });
});
