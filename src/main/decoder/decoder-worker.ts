/**
 * Entry point of the decoder process, an Electron `utilityProcess` (ADR 0012): everything that
 * parses an untrusted comic file runs here, so a crash or a runaway allocation stops this process
 * instead of the app. Bundled on its own as `decoder-worker.cjs` (`vite.decoder.config.mts`).
 * @module
 */
import type { MessagePortMain } from 'electron';

import { applyLanguage } from '../../shared/i18n';
import { errorText } from '../../shared/errors';
import { createDecoderHandlers, type DecoderHandlers } from './decoder-handlers';
import { createCallTracker, type CallTracker } from './call-tracker';
import { STREAMED_METHODS, type DecoderInbound, type DecoderRequest, type DecoderResponse } from './protocol';

let handlers: (DecoderHandlers & { setSidecarCovers(enabled: boolean): void }) | undefined;

const streamed: ReadonlySet<string> = new Set(STREAMED_METHODS);

async function run(request: DecoderRequest, tracker: CallTracker): Promise<DecoderResponse> {
  try {
    if (!handlers) {
      throw new Error('Decoder not initialised');
    }
    const handler = handlers[request.method] as (...args: unknown[]) => Promise<unknown>;
    // The long calls get their context first: the signal that stops them and the way to report progress.
    const args = streamed.has(request.method) ? [tracker.begin(request.id), ...request.args] : request.args;
    return { type: 'response', id: request.id, ok: true, result: await handler(...args) };
  } catch (error) {
    return {
      type: 'response',
      id: request.id,
      ok: false,
      message: errorText(error),
    };
  } finally {
    tracker.end(request.id);
  }
}

function serve(port: MessagePortMain): void {
  const tracker = createCallTracker((progress) => port.postMessage(progress));
  port.on('message', ({ data }) => {
    const message = data as DecoderInbound;
    if (message.type === 'init') {
      applyLanguage(message.language);
      handlers = createDecoderHandlers(message.thumbnailsDirectory, message.sidecarCovers);
    } else if (message.type === 'language') {
      applyLanguage(message.language);
    } else if (message.type === 'sidecarCovers') {
      handlers?.setSidecarCovers(message.enabled);
    } else if (message.type === 'cancel') {
      tracker.cancel(message.id);
    } else {
      // The context is made before the first await, so a `cancel` that follows the request at once finds it.
      void run(message, tracker).then((response) => port.postMessage(response));
    }
  });
  port.start();
}

// The main process hands over the port to talk through right after forking.
process.parentPort.once('message', ({ ports }) => serve(ports[0]));
