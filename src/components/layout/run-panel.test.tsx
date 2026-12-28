// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RunSession } from '@/lib/run-store';
import { renderWithSkeudenn } from '@/test/skeudenn';
import { RunPanel } from './run-panel';

afterEach(cleanup);

const running: RunSession = {
  action: 'organizeAll',
  view: undefined,
  outcome: null,
  step: {
    label: 'Rangement…',
    resync: false,
    stopping: false,
    progress: { phase: 'importing', processed: 3, total: 10, currentFile: '/lib/Tintin/Tintin.cbz' },
  },
};

function show(session: RunSession, collapsed = false) {
  const handlers = { onOpen: vi.fn(), onStop: vi.fn(), onDismiss: vi.fn() };
  renderWithSkeudenn(<RunPanel session={session} collapsed={collapsed} {...handlers} />);
  return handlers;
}

describe('RunPanel', () => {
  it('shows the action, what it does, the gauge and the file in hand, and stops or reopens it', () => {
    const { onOpen, onStop } = show(running);
    expect(screen.getByText('Organiser toute la bibliothèque')).toBeTruthy();
    expect(screen.getByText('Rangement…')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('3');
    expect(screen.getByText(/3 \/ 10 · Tintin\.cbz/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Arrêter « Organiser/ }));
    expect(onStop).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTitle(/Ouvrir « Organiser/));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('says the step of a resynchronization, and that it is stopping', () => {
    const step = { index: 2, count: 4, name: 'scan' as const, folder: '/lib/Comics' };
    const resync: RunSession = {
      ...running,
      action: 'resync',
      step: { ...running.step!, resync: true, progress: { ...running.step!.progress!, step } },
    };
    show(resync);
    expect(screen.getByText(/Étape 2\/4/)).toBeTruthy();
    cleanup();

    show({ ...resync, step: { ...resync.step!, stopping: true } });
    expect(screen.getByText('Arrêt en cours…')).toBeTruthy();
    expect((screen.getByRole('button', { name: /Arrêter « / }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('keeps how a background step ended, until it is reopened or dismissed', () => {
    const ended: RunSession = { ...running, step: null, outcome: { status: 'done', message: '3 BD déplacées' } };
    const { onOpen, onDismiss } = show(ended);
    expect(screen.getByText('Organiser toute la bibliothèque : terminé')).toBeTruthy();
    expect(screen.getByText('3 BD déplacées')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('button', { name: /Arrêter/ })).toBeNull();

    fireEvent.click(screen.getByTitle(/Ouvrir « Organiser/));
    expect(onOpen).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['stopped', 'arrêté'],
    ['failed', 'échec'],
    ['review', 'à vérifier'],
  ] as const)('words a %s outcome', (status, text) => {
    show({ ...running, step: null, outcome: { status, message: 'Un résumé' } });
    expect(screen.getByText(new RegExp(`: ${text}$`))).toBeTruthy();
  });

  it('keeps one icon in the rail, with the same click, and a stop or dismiss under it', () => {
    const { onOpen, onStop } = show(running, true);
    expect(screen.queryByText('Rangement…')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Ouvrir « Organiser/ }));
    fireEvent.click(screen.getByRole('button', { name: /Arrêter « Organiser/ }));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    cleanup();

    const { onDismiss } = show({ ...running, step: null, outcome: { status: 'done', message: 'ok' } }, true);
    act(() => screen.getByRole('button', { name: 'Fermer' }).click());
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
