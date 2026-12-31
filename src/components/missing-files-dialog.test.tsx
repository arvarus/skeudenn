// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MissingFiles, RemoveMissingResult } from '@/shared/library';
import { renderWithSkeudenn } from '@/test/skeudenn';
import { MissingFilesDialog } from './missing-files-dialog';

afterEach(cleanup);

const missing: MissingFiles = {
  token: 'token',
  books: [
    { id: 'gone', title: 'Astérix', path: '/books/asterix.cbz', kind: 'deleted' },
    { id: 'away', title: 'Tintin', path: '/usb/tintin.cbz', kind: 'inaccessible' },
  ],
};

function show(result: RemoveMissingResult = { status: 'ok', removed: 1, kept: 0 }) {
  const removeMissingFiles = vi.fn(async () => result);
  renderWithSkeudenn(<MissingFilesDialog />, {
    library: {
      takeMissingFiles: async () => missing,
      onMissingFiles: () => () => undefined,
      removeMissingFiles,
    },
  });
  return removeMissingFiles;
}

const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;

describe('MissingFilesDialog', () => {
  it('ticks the deleted books only, and removes exactly the ticked ones', async () => {
    const remove = show();
    await screen.findByText('Fichiers manquants');
    expect(box(/Astérix/).checked).toBe(true);
    expect(box(/Tintin/).checked).toBe(false);
    expect(screen.getByText(/de tous les utilisateurs/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Retirer 1 livre' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(remove).toHaveBeenCalledWith('token', ['gone']);
  });

  it('removes nothing when closed', async () => {
    const remove = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Tout conserver' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it('shows the refusal of another run and stays open', async () => {
    show({ status: 'error', message: 'Une resynchronisation est en cours.' });
    fireEvent.click(await screen.findByRole('button', { name: 'Retirer 1 livre' }));
    expect(await screen.findByText('Une resynchronisation est en cours.')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('says what was kept', async () => {
    show({ status: 'ok', removed: 0, kept: 1 });
    fireEvent.click(await screen.findByRole('button', { name: 'Retirer 1 livre' }));
    expect(await screen.findByText(/1 livre a été conservé/)).toBeTruthy();
  });
});
