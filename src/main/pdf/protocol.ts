/**
 * Messages between the main process and the PDF process, the short-lived process that reads one PDF for the
 * scanned-PDF to CBZ conversion (ADR 0033, ADR 0035).
 * @module
 */
import type { Language } from '../../shared/i18n';
import type { PdfAnalysis, PdfConversion } from '../services/pdf-converter';

/** The calls the PDF process answers, as the main process sees them: the arguments and what the call resolves to. */
export interface PdfJobMethods {
  /** Says whether a PDF is a pure scan that can be copied page by page (see `analyzePdf()`). Reports each page. */
  analyzePdf(pdfPath: string): PdfAnalysis;
  /** Writes a scanned PDF as a CBZ of its own JPEG images (see `convertPdfToCbz()`). Reports each page written. */
  convertPdf(pdfPath: string, cbzPath: string): PdfConversion;
}

/** Name of a {@link PdfJobMethods} call. */
export type PdfJobMethod = keyof PdfJobMethods;

/** The one job a PDF process is given, main → process: what to do, and the language its error messages come in. */
export type PdfJobRequest = {
  [M in PdfJobMethod]: { type: 'job'; method: M; args: Parameters<PdfJobMethods[M]>; language: Language };
}[PdfJobMethod];

/** The progress of the job, process → main: `processed` of `total` pages are done. */
export interface PdfJobProgress {
  type: 'progress';
  processed: number;
  total: number;
}

/** The answer to the job, process → main, sent once; a failure carries the (already translated) message. */
export type PdfJobResponse = { type: 'response'; ok: true; result: unknown } | { type: 'response'; ok: false; message: string };

/** What the PDF process sends: the progress of the job, then its answer. */
export type PdfJobOutbound = PdfJobProgress | PdfJobResponse;

/** The file a conversion writes the CBZ to before giving it its name (`pdf-converter.ts`); what is left of it when the process is killed. */
export function convertingTemporaryPath(cbzPath: string): string {
  return `${cbzPath}.converting.tmp`;
}
