/**
 * What the conversion of a book's scanned PDF to a CBZ tells the user when it can't be done.
 * @module
 */
import { t } from './i18n';
import type { PdfConversionUnavailable } from './library';

/** The message, in the interface language, that says why a book's PDF can't be converted. */
export function pdfConversionUnavailableMessage(reason: PdfConversionUnavailable): string {
  return t(`errors:pdfConversion.unavailable.${reason}`);
}
