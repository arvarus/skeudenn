/**
 * The window of "Convertir en CBZ…" (ADR 0033): when the button is offered and enabled, and how a run's
 * progress is worded. Pure, so it is tested without the window.
 * @module
 */
import { comicFormat } from '@/shared/comic';
import { t } from '@/shared/i18n';
import type { PdfConversionStatus } from '@/shared/library';
import { pdfConversionUnavailableMessage } from '@/shared/pdf-conversion';

/** How the "Convertir en CBZ…" button of a book's edit window looks. */
export interface ConvertButtonState {
  /** False for a book that isn't a PDF: the button isn't there at all. */
  visible: boolean;
  /** True once the main process said the PDF can be converted. */
  enabled: boolean;
  /** Why it is disabled, in the interface language, shown next to the button; null when enabled, or while the main process hasn't answered. */
  hint: string | null;
}

/**
 * The state of the button for the book at `path`, given the main process's `status` of its conversion (null
 * until it answers, or when it couldn't be asked): a PDF only, enabled only when the main process says so,
 * and disabled with the reason otherwise.
 */
export function convertButtonState(path: string, status: PdfConversionStatus | null): ConvertButtonState {
  if (comicFormat(path) !== 'PDF') return { visible: false, enabled: false, hint: null };
  if (status === null) return { visible: true, enabled: false, hint: null };
  if (status.status === 'ok') return { visible: true, enabled: true, hint: null };
  return { visible: true, enabled: false, hint: pdfConversionUnavailableMessage(status.reason) };
}

/**
 * "Page 12 / 48" for a decoder progress of `processed` pages done out of `total`: the page being worked on, so
 * the first progress (nothing done yet) reads "Page 1 / 48" and the last "Page 48 / 48".
 */
export function pageProgressText(processed: number, total: number): string {
  return t('bookEdit:pdf.page', { page: Math.min(processed + 1, total), total });
}
