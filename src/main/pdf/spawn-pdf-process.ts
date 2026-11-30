/**
 * Starts a PDF process as an Electron `utilityProcess` and tells how much memory it holds.
 * @module
 */
import { app, utilityProcess } from 'electron';
import path from 'node:path';

import type { PdfProcess } from './pdf-runner';
import type { PdfJobOutbound } from './protocol';

/** Forks `pdf-process.cjs` (next to the main bundle): one process for one job, killed by the runner when it is over. */
export function spawnPdfProcess(): PdfProcess {
  const child = utilityProcess.fork(path.join(__dirname, 'pdf-process.cjs'), [], { serviceName: 'Skeudenn PDF reader' });
  return {
    post: (message) => child.postMessage(message),
    onMessage: (listener) => {
      child.on('message', (message) => listener(message as PdfJobOutbound));
    },
    onExit: (listener) => {
      child.once('exit', listener);
    },
    kill: () => {
      child.kill();
    },
    memoryBytes: () => {
      const pid = child.pid;
      if (pid === undefined) return null;
      const metric = app.getAppMetrics().find((candidate) => candidate.pid === pid);
      // Kilobytes of resident memory (the working set).
      return metric ? metric.memory.workingSetSize * 1024 : null;
    },
  };
}
