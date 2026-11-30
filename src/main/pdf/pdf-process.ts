/**
 * Entry point of the PDF process, an Electron `utilityProcess` (ADR 0035): one process per analysis or conversion,
 * ended when the job is. Loading a PDF with `pdf-lib` can take any amount of memory and time on a booby-trapped
 * file and can't be interrupted, so it runs here, apart from the decoder process (and its open archives) and the
 * main process; the main process kills it to stop the job, or when it grows past its memory limit. Bundled on its own
 * as `pdf-process.cjs` (`vite.decoder.config.mts`).
 * @module
 */
import { runPdfJob } from './pdf-job';
import type { PdfJobRequest } from './protocol';

const port = process.parentPort;

// The main process sends the job right after forking; the process has nothing else to do.
port.once('message', ({ data }) => {
  void runPdfJob(data as PdfJobRequest, (message) => port.postMessage(message)).then((response) => {
    port.postMessage(response);
    // The main process kills this process once it has the answer; this is only for one that never does.
    setTimeout(() => process.exit(0), 10_000);
  });
});
