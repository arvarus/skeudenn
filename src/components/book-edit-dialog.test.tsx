// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PdfConversionStatus } from '@/shared/library';
import { libraryEntry } from '@/test/fixtures';
import { renderWithSkeudenn } from '@/test/skeudenn';
import { BookEditDialog } from './book-edit-dialog';

vi.mock('@/components/book-cover', () => ({ BookCover: () => null }));
vi.mock('@/components/convert-pdf-dialog', () => ({
  ConvertPdfDialog: ({ onClose, onConverted }: { onClose: () => void; onConverted: (keptPdf: boolean) => void }) => (
    <div>
      <p>Fenêtre de conversion</p>
      <button onClick={() => onConverted(false)}>Terminé</button>
      <button onClick={() => onConverted(true)}>Terminé, PDF conservé</button>
      <button onClick={onClose}>Fermer la conversion</button>
    </div>
  ),
}));

afterEach(cleanup);

/** Renders the edit window of a book at `path`; `status` is what the main process answers about its conversion (never, when `'pending'`). */
function open(path: string, status: PdfConversionStatus | 'pending' = { status: 'ok' }) {
  const onClose = vi.fn();
  const pdfConversionStatus = vi.fn(() => (status === 'pending' ? new Promise<PdfConversionStatus>(() => undefined) : Promise.resolve(status)));
  renderWithSkeudenn(<BookEditDialog entry={libraryEntry('b', { path })} onClose={onClose} onSaved={vi.fn()} />, {
    library: { pdfConversionStatus },
  });
  return { pdfConversionStatus, onClose };
}

const convertButton = () => screen.getByRole('button', { name: 'Convertir en CBZ…' }) as HTMLButtonElement;

describe('"Convertir en CBZ…" in the edit window', () => {
  it('is not offered for a book that is not a PDF, and the main process is not asked', () => {
    const { pdfConversionStatus } = open('/organized/book.cbz');
    expect(screen.queryByRole('button', { name: 'Convertir en CBZ…' })).toBeNull();
    expect(pdfConversionStatus).not.toHaveBeenCalled();
  });

  it('is enabled for a PDF the main process says can be converted', async () => {
    const { pdfConversionStatus } = open('/organized/book.pdf');
    await waitFor(() => expect(convertButton().disabled).toBe(false));
    expect(pdfConversionStatus).toHaveBeenCalledWith('b');
  });

  it('is disabled while the main process has not answered', () => {
    open('/organized/book.pdf', 'pending');
    expect(convertButton().disabled).toBe(true);
  });

  it('is disabled with the reason the main process gives', async () => {
    open('/elsewhere/book.pdf', { status: 'unavailable', reason: 'outsideOrganizedFolder' });
    const hint = await screen.findByText('Seuls les livres du dossier organisé peuvent être convertis : organisez d’abord ce livre.');
    expect(convertButton().disabled).toBe(true);
    expect(convertButton().getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('opens the conversion window, and closes the edit window once the book was converted', async () => {
    const { onClose } = open('/organized/book.pdf');
    await waitFor(() => expect(convertButton().disabled).toBe(false));

    fireEvent.click(convertButton());
    expect(screen.getByText('Fenêtre de conversion')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Fermer la conversion' }));
    expect(screen.queryByText('Fenêtre de conversion')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(convertButton());
    fireEvent.click(screen.getByRole('button', { name: 'Terminé' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open, with its edits, when the conversion kept the PDF, and offers no second conversion', async () => {
    const { onClose } = open('/organized/book.pdf');
    await waitFor(() => expect(convertButton().disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('Titre'), { target: { value: 'Mon titre' } });

    fireEvent.click(convertButton());
    fireEvent.click(screen.getByRole('button', { name: 'Terminé, PDF conservé' }));

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('Mon titre')).toBeTruthy();
    expect(convertButton().disabled).toBe(true);
    expect(screen.getByText('Le CBZ a été ajouté à votre bibliothèque : le PDF reste tel quel.')).toBeTruthy();
  });
});
