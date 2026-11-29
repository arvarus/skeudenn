// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { appData } from '@/lib/app-data';
import type { AnalyzePdfResult, ConvertPdfResult } from '@/shared/library';
import { libraryEntry } from '@/test/fixtures';
import { deferred, scanProgressChannel } from '@/test/runs';
import { renderWithSkeudenn, type FakeSkeudenn } from '@/test/skeudenn';
import { ConvertPdfDialog } from './convert-pdf-dialog';

afterEach(cleanup);
// The renderer's data store is one per test file: each test starts with the box unticked, the default.
beforeEach(() => appData.updateSetting('keepPdfWhenConverting', false, async () => undefined));

const entry = libraryEntry('green-manor', { path: '/organized/Green Manor/Green Manor T01.pdf' });

/** Renders the window with `library` faked and a progress channel the test pushes through. */
function open(library: FakeSkeudenn['library'] = {}, settings: FakeSkeudenn['settings'] = {}) {
  const channel = scanProgressChannel();
  const onClose = vi.fn();
  const onConverted = vi.fn();
  renderWithSkeudenn(<ConvertPdfDialog entry={entry} onClose={onClose} onConverted={onConverted} />, {
    library: { onScanProgress: channel.onScanProgress, ...library },
    settings,
  });
  return { ...channel, onClose, onConverted };
}

const convertible = (pageCount = 48): AnalyzePdfResult => ({ status: 'convertible', pageCount });

describe('ConvertPdfDialog', () => {
  it('reads the PDF as it opens, once, showing its progress page by page', async () => {
    const pending = deferred<AnalyzePdfResult>();
    const analyzePdf = vi.fn(() => pending.promise);
    const { push } = open({ analyzePdf });

    expect(analyzePdf).toHaveBeenCalledTimes(1);
    expect(analyzePdf).toHaveBeenCalledWith('green-manor');
    push({ phase: 'importing', processed: 11, total: 48, currentFile: entry.path });
    expect(await screen.findByText(/Page 12 \/ 48/)).toBeTruthy();
    // It can't be closed while it runs: only a stop is offered.
    expect(screen.queryByRole('button', { name: 'Convertir' })).toBeNull();
    expect(screen.getByRole('button', { name: /Arrêter/ })).toBeTruthy();
    await act(async () => pending.resolve(convertible()));
  });

  it('says a scan can be converted, with its page count, and offers "Convertir"', async () => {
    open({ analyzePdf: vi.fn(async () => convertible()) });
    expect(await screen.findByText(/ses 48 pages sont des images JPEG, copiées telles quelles/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Convertir' })).toBeTruthy();
  });

  it('converts, shows the pages written, then reports how many were converted', async () => {
    const pending = deferred<ConvertPdfResult>();
    const convertPdf = vi.fn(() => pending.promise);
    const { push, onClose, onConverted } = open({ analyzePdf: vi.fn(async () => convertible(3)), convertPdf });

    fireEvent.click(await screen.findByRole('button', { name: 'Convertir' }));
    expect(convertPdf).toHaveBeenCalledWith('green-manor', false);
    push({ phase: 'importing', processed: 1, total: 3, currentFile: entry.path });
    expect(await screen.findByText(/Page 2 \/ 3/)).toBeTruthy();

    await act(async () => pending.resolve({ status: 'ok', pageCount: 3 }));
    expect(screen.getByText('Converti : 3 pages.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Convertir' })).toBeNull();

    // The book is another file now: the window it was opened from is told when this one closes.
    expect(onConverted).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Fermer' })[0]!);
    expect(onConverted).toHaveBeenCalledTimes(1);
    expect(onConverted).toHaveBeenCalledWith(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('"Conserver le PDF dans ma bibliothèque"', () => {
    const keepBox = () => screen.getByRole('checkbox', { name: 'Conserver le PDF dans ma bibliothèque' }) as HTMLInputElement;

    it('is offered with "Convertir", unticked at first, saying what happens to the book', async () => {
      open({ analyzePdf: vi.fn(async () => convertible()) });
      await screen.findByRole('button', { name: 'Convertir' });
      expect(keepBox().checked).toBe(false);
      expect(screen.getByText(/Le livre garde sa progression, sa note et ses listes, et devient le CBZ/)).toBeTruthy();
    });

    it('is not offered when the PDF can not be converted', async () => {
      open({ analyzePdf: vi.fn(async () => ({ status: 'unsupported' as const, pageCount: 3, unsupportedPages: 3, unsupportedAtLeast: false, oversized: false })) });
      await screen.findByText('Skeudenn ne gère pas encore ce type de conversion de PDF.');
      expect(screen.queryByRole('checkbox')).toBeNull();
    });

    it('is remembered as a personal setting when ticked, and sent with the conversion', async () => {
      const set = vi.fn(async () => undefined);
      const convertPdf = vi.fn(async () => ({ status: 'ok' as const, pageCount: 48 }));
      const { onConverted } = open({ analyzePdf: vi.fn(async () => convertible()), convertPdf }, { set });
      await screen.findByRole('button', { name: 'Convertir' });

      fireEvent.click(keepBox());
      expect(set).toHaveBeenCalledWith('keepPdfWhenConverting', true);
      expect(keepBox().checked).toBe(true);
      expect(screen.getByText(/Le PDF et son livre ne changent pas/)).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Convertir' }));
      expect(convertPdf).toHaveBeenCalledWith('green-manor', true);
      expect(await screen.findByText('Le CBZ a été ajouté à votre bibliothèque, à côté du PDF.')).toBeTruthy();

      // The book is untouched: the edit window is told it was kept.
      fireEvent.click(screen.getAllByRole('button', { name: 'Fermer' })[0]!);
      expect(onConverted).toHaveBeenCalledWith(true);
    });

    it('says that nothing was added when a conversion that keeps the PDF is stopped', async () => {
      const pending = deferred<ConvertPdfResult>();
      const { onConverted } = open(
        { analyzePdf: vi.fn(async () => convertible()), convertPdf: () => pending.promise, cancelRun: vi.fn(async () => true) },
        { set: vi.fn(async () => undefined) },
      );
      await screen.findByRole('button', { name: 'Convertir' });
      fireEvent.click(keepBox());
      fireEvent.click(screen.getByRole('button', { name: 'Convertir' }));
      fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
      await act(async () => pending.resolve({ status: 'cancelled' }));

      expect(screen.getByText('Rien n’a été modifié : aucun CBZ n’a été ajouté.')).toBeTruthy();
      fireEvent.click(screen.getAllByRole('button', { name: 'Fermer' })[0]!);
      expect(onConverted).not.toHaveBeenCalled();
    });
  });

  it('refuses a PDF that is not a pure scan, with the message and how many pages are not images, and offers no conversion', async () => {
    open({ analyzePdf: vi.fn(async () => ({ status: 'unsupported' as const, pageCount: 210, unsupportedPages: 207, unsupportedAtLeast: false, oversized: false })) });
    expect(await screen.findByText('Skeudenn ne gère pas encore ce type de conversion de PDF.')).toBeTruthy();
    expect(screen.getByText('207 pages ne sont pas des images numérisées.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Convertir' })).toBeNull();
  });

  it('says "at least" when the reading stopped early, and why a scan with shared images is refused', async () => {
    open({ analyzePdf: vi.fn(async () => ({ status: 'unsupported' as const, pageCount: 3000, unsupportedPages: 20, unsupportedAtLeast: true, oversized: false })) });
    expect(await screen.findByText('Au moins 20 pages ne sont pas des images numérisées.')).toBeTruthy();
    cleanup();
    open({ analyzePdf: vi.fn(async () => ({ status: 'unsupported' as const, pageCount: 40, unsupportedPages: 0, unsupportedAtLeast: false, oversized: true })) });
    expect(await screen.findByText(/Les mêmes images servent sur plusieurs pages/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Convertir' })).toBeNull();
  });

  it('stops the reading on "Arrêter", then offers to read again', async () => {
    const first = deferred<AnalyzePdfResult>();
    const analyzePdf = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValueOnce(convertible());
    const cancelRun = vi.fn(async () => true);
    open({ analyzePdf, cancelRun });

    fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
    expect(cancelRun).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve({ status: 'cancelled' }));
    expect(screen.getByText('Lecture arrêtée : rien n’a été modifié.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Convertir' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Relire' }));
    expect(await screen.findByRole('button', { name: 'Convertir' })).toBeTruthy();
    expect(analyzePdf).toHaveBeenCalledTimes(2);
  });

  it('reports a stopped conversion as changing nothing, and does not tell the edit window', async () => {
    const pending = deferred<ConvertPdfResult>();
    const cancelRun = vi.fn(async () => true);
    const { onConverted } = open({ analyzePdf: vi.fn(async () => convertible()), convertPdf: () => pending.promise, cancelRun });

    fireEvent.click(await screen.findByRole('button', { name: 'Convertir' }));
    fireEvent.click(screen.getByRole('button', { name: /Arrêter/ }));
    await act(async () => pending.resolve({ status: 'cancelled' }));

    expect(screen.getByText(/Arrêté avant la fin/)).toBeTruthy();
    expect(screen.getByText('Rien n’a été modifié : le PDF reste le fichier du livre.')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Fermer' })[0]!);
    expect(onConverted).not.toHaveBeenCalled();
  });

  it('shows the refusal of the reading, and of the conversion, keeping the way to try again', async () => {
    const convertPdf = vi.fn(async () => ({ status: 'error' as const, message: 'Une conversion est déjà en cours.' }));
    const analyzePdf = vi
      .fn()
      .mockResolvedValueOnce({ status: 'error', message: 'Ce PDF n’a pas pu être lu.' })
      .mockResolvedValueOnce(convertible());
    open({ analyzePdf, convertPdf });

    expect(await screen.findByText('Ce PDF n’a pas pu être lu.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Relire' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Convertir' }));
    expect(await screen.findByText('Une conversion est déjà en cours.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Convertir' })).toBeTruthy();
  });

  it('shows a generic failure when the call itself fails', async () => {
    open({ analyzePdf: vi.fn(async () => Promise.reject(new Error('boom'))) });
    expect(await screen.findByText('L’opération a échoué.')).toBeTruthy();
  });
});
