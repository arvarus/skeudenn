import { Menu, type Input, type MenuItemConstructorOptions } from 'electron';

import { t } from '../shared/i18n';

/**
 * The application menu, as a template, or `null` where the app has no menu bar: Windows and Linux,
 * where the menu is part of the window (and `Alt` would bring it up). There, Chromium handles the
 * editing shortcuts of text fields and the system closes the window (`Alt+F4`).
 *
 * macOS keeps its menu, in the system bar: `Cmd+C`, `Cmd+V` or `Cmd+Q` only work through it. Only
 * roles that do something here are kept (Electron's default menu has reload, zoom, Help links…):
 * quit and close, the editing commands, fullscreen, minimize. The developer tools entry only exists
 * in development mode.
 */
export function buildMenuTemplate(options: { isMac: boolean; isDevMode: boolean }): MenuItemConstructorOptions[] | null {
  const { isMac, isDevMode } = options;
  if (!isMac) return null;
  const view: MenuItemConstructorOptions[] = [{ role: 'togglefullscreen' }];
  if (isDevMode) {
    view.push({ type: 'separator' }, { role: 'toggleDevTools' });
  }
  return [
    { role: 'appMenu' },
    { label: t('menu:file'), submenu: [{ role: 'close' }] },
    {
      label: t('menu:edit'),
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    { label: t('menu:view'), submenu: view },
    { label: t('menu:window'), submenu: [{ role: 'minimize' }, { role: 'close' }] },
  ];
}

/**
 * Whether a key event of the page is `Ctrl+Shift+I`, the developer tools shortcut. Without a menu
 * bar (see {@link buildMenuTemplate}) no menu role provides it: `main.ts` listens for it in
 * development mode.
 */
export function isDevToolsShortcut(input: Pick<Input, 'type' | 'key' | 'control' | 'shift' | 'alt' | 'meta'>): boolean {
  return (
    input.type === 'keyDown' && input.control && input.shift && !input.alt && !input.meta && input.key.toLowerCase() === 'i'
  );
}

/**
 * Installs the application menu in the current language, or removes it (see
 * {@link buildMenuTemplate}); called again when the language changes.
 */
export function applyAppMenu(isDevMode: boolean): void {
  const template = buildMenuTemplate({ isMac: process.platform === 'darwin', isDevMode });
  Menu.setApplicationMenu(template && Menu.buildFromTemplate(template));
}
