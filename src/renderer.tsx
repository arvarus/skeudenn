// Renderer entry point, loaded by Vite. Runs in a sandboxed browser context:
// no Node.js access here — go through `window.skeudenn` (see preload.ts).
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider, createRouter, createMemoryHistory } from '@tanstack/react-router';
import { I18nextProvider } from 'react-i18next';

import { applyInterfaceLanguage, keepInterfaceLanguageInSync, keepThemeInSync, loadSystemLanguages } from './hooks/use-settings';
import { afterPaint } from './lib/after-paint';
import { appData } from './lib/app-data';
import { reportRendererError } from './lib/error-report';
import './index.css';
import { routeTree } from './routeTree.gen';
import { i18n } from './shared/i18n';

// Memory history: the renderer is served from a local file in production,
// so there is no meaningful URL to sync with.
const router = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: ['/'] }),
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

const container = document.getElementById('root');
if (!container) {
  throw new Error('Missing #root element in index.html');
}

// A file dropped outside a drop target would make Chromium navigate to it (replacing the UI with
// its PDF viewer, or loading a page). Cancelling the default here leaves the components' own
// handlers (reading lists in the sidebar and on /lists) untouched: they run on the same events.
for (const type of ['dragover', 'drop']) {
  document.addEventListener(type, (event) => event.preventDefault());
}

// Recorded in the debug log when the debug mode is on; the console still shows them.
window.addEventListener('error', (event) => reportRendererError('error', event.error ?? event.message));
window.addEventListener('unhandledrejection', (event) => reportRendererError('rejection', event.reason));

const root = createRoot(container, {
  // Errors an error boundary caught don't reach `window`; React's default only prints them.
  onCaughtError: (error) => {
    console.error(error);
    reportRendererError('react', error);
  },
});
const render = () =>
  root.render(
    <StrictMode>
      <I18nextProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nextProvider>
    </StrictMode>,
  );

// The main process opens the database (long, on a slow disk) only once the spinner of index.html is on screen;
// no other channel is registered before. The language is applied before the first render, so the UI never shows
// up in another one first.
afterPaint()
  .then(() => window.skeudenn.app.start())
  .then(() => {
    appData.start();
    return Promise.all([appData.ready, loadSystemLanguages()]);
  })
  .then(() => applyInterfaceLanguage(appData.getSettings().language))
  .catch(() => applyInterfaceLanguage('system'))
  .finally(() => {
    keepInterfaceLanguageInSync();
    keepThemeInSync();
    render();
  });
