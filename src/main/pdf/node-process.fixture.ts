/**
 * Test support: the PDF process's job under plain Node, as a forked child talking over its IPC channel instead of an
 * Electron `utilityProcess` port. The integration test bundles it (`pdf-process.integration.test.ts`) to run the real
 * scan in a real separate process. Only that test builds it; the app never does.
 * @module
 */
import { runPdfJob } from './pdf-job';
import type { PdfJobRequest } from './protocol';

process.once('message', (request) => {
  void runPdfJob(request as PdfJobRequest, (message) => process.send?.(message)).then((response) => process.send?.(response));
});
