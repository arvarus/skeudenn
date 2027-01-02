import { describe, expect, it } from 'vitest';

import { buildMenuTemplate, isDevToolsShortcut } from './app-menu';

const roles = (template: NonNullable<ReturnType<typeof buildMenuTemplate>>) =>
  template.flatMap((item) => (Array.isArray(item.submenu) ? item.submenu : [item])).map((item) => item.role);

const macMenu = (isDevMode: boolean) => {
  const template = buildMenuTemplate({ isMac: true, isDevMode });
  if (!template) throw new Error('No menu on macOS');
  return template;
};

describe('buildMenuTemplate', () => {
  it('has no menu on Windows and Linux, in development mode either', () => {
    expect(buildMenuTemplate({ isMac: false, isDevMode: false })).toBeNull();
    expect(buildMenuTemplate({ isMac: false, isDevMode: true })).toBeNull();
  });

  it('starts with the app menu on macOS and keeps the editing commands', () => {
    const template = macMenu(false);
    expect(template[0].role).toBe('appMenu');
    expect(roles(template)).toEqual(expect.arrayContaining(['close', 'copy', 'paste', 'selectAll', 'togglefullscreen']));
    expect(roles(template)).not.toContain('toggleDevTools');
    expect(roles(template)).not.toContain('reload');
  });

  it('adds the developer tools on macOS in development mode', () => {
    expect(roles(macMenu(true))).toContain('toggleDevTools');
  });
});

describe('isDevToolsShortcut', () => {
  const input = { type: 'keyDown', key: 'I', control: true, shift: true, alt: false, meta: false };

  it('matches Ctrl+Shift+I', () => {
    expect(isDevToolsShortcut(input)).toBe(true);
    expect(isDevToolsShortcut({ ...input, key: 'i' })).toBe(true);
  });

  it('ignores other keys, other modifiers and key releases', () => {
    expect(isDevToolsShortcut({ ...input, key: 'J' })).toBe(false);
    expect(isDevToolsShortcut({ ...input, control: false })).toBe(false);
    expect(isDevToolsShortcut({ ...input, shift: false })).toBe(false);
    expect(isDevToolsShortcut({ ...input, alt: true })).toBe(false);
    expect(isDevToolsShortcut({ ...input, type: 'keyUp' })).toBe(false);
  });
});
