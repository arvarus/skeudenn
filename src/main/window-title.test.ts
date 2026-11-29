import { describe, expect, it } from 'vitest';

import { windowTitle } from './window-title';

describe('windowTitle', () => {
  it('puts the version after the app name', () => {
    expect(windowTitle('0.27.0')).toBe('Skeudenn 0.27.0');
  });

  it('uses the version verbatim', () => {
    expect(windowTitle('1.0.0-beta.1+build.5')).toBe('Skeudenn 1.0.0-beta.1+build.5');
  });
});
