// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { appRuns } from '@/lib/app-runs';
import { deferred, scanProgressChannel } from '@/test/runs';
import { renderWithSkeudenn } from '@/test/skeudenn';
import { LibrarySyncStatus } from './library-sync-status';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

afterEach(() => {
  cleanup();
  navigate.mockClear();
});

function show(collapsed = false, library: Parameters<typeof renderWithSkeudenn>[1] = {}) {
  const channel = scanProgressChannel();
  renderWithSkeudenn(<LibrarySyncStatus collapsed={collapsed} />, {
    ...library,
    library: {
      onScanProgress: channel.onScanProgress,
      resyncStatus: vi.fn(async () => null),
      takeStartupOrganization: vi.fn(async () => null),
      cancelRun: vi.fn(async () => true),
      ...library.library,
    },
  });
  return channel;
}

/** Starts a step of `action` in the store, with no dialog mounted: a run in the background. */
function background(action: 'organizeAll' | 'duplicates') {
  const task = deferred<string>();
  void act(() => {
    void appRuns.start(action, { error: null }, () => task.promise, {
      label: 'Rangement…',
      settle: (_result, view) => ({ view, outcome: { status: 'review', message: '2 groupes trouvés' } }),
    });
  });
  return task;
}

describe('LibrarySyncStatus with the run of an Organisation action', () => {
  it('shows a run sent to the background, with its progress, whatever the page', async () => {
    const channel = show();
    expect(await screen.findByText('Jamais synchronisée')).toBeTruthy();
    background('organizeAll');
    expect(screen.getByText('Organiser toute la bibliothèque')).toBeTruthy();
    expect(screen.getByText('Rangement…')).toBeTruthy();

    channel.push({ phase: 'importing', processed: 4, total: 8, currentFile: '/lib/Spirou.cbz' });
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('4');
    expect(screen.getByText(/4 \/ 8 · Spirou\.cbz/)).toBeTruthy();
  });

  it('stops it, whatever kind of run it is, through the main process', async () => {
    const cancelRun = vi.fn(async () => true);
    show(false, { library: { cancelRun } });
    background('organizeAll');
    fireEvent.click(screen.getByRole('button', { name: /Arrêter « Organiser/ }));
    expect(cancelRun).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Arrêt en cours…')).toBeTruthy();
  });

  it('opens the dialog on click: it asks the Organisation page and goes there', () => {
    show();
    background('duplicates');
    fireEvent.click(screen.getByTitle(/Ouvrir « Rechercher/));
    expect(navigate).toHaveBeenCalledWith({ to: '/settings/organization' });
    expect(appRuns.getSnapshot().reopen).toBe('duplicates');
  });

  it('keeps the outcome of a run that ended in the background instead of the last synchronization, until dismissed', async () => {
    show();
    const task = background('duplicates');
    await act(async () => task.resolve('x'));
    expect(screen.getByText('Rechercher les doublons : à vérifier')).toBeTruthy();
    expect(screen.getByText('2 groupes trouvés')).toBeTruthy();
    expect(screen.queryByText('Jamais synchronisée')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    expect(screen.getByText('Jamais synchronisée')).toBeTruthy();
  });

  it('is replaced by the next synchronization started from the panel, which dismisses the outcome', async () => {
    const resync = deferred<never>();
    show(false, { library: { resync: vi.fn(() => resync.promise) } });
    const task = background('duplicates');
    await act(async () => task.resolve('x'));

    fireEvent.click(screen.getByRole('button', { name: 'Synchroniser la bibliothèque' }));
    expect(appRuns.getSession()).toBeNull();
  });

  it('keeps one icon in the collapsed rail', () => {
    show(true);
    background('organizeAll');
    expect(screen.queryByText('Rangement…')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Ouvrir « Organiser/ }));
    expect(navigate).toHaveBeenCalledWith({ to: '/settings/organization' });
  });
});
