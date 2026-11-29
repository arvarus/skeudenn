import { beforeAll, describe, expect, it } from 'vitest';

import { applyLanguage } from '@/shared/i18n';
import { PDF_CONVERSION_UNAVAILABLE } from '@/shared/library';
import { convertButtonState, pageProgressText } from './pdf-conversion';

beforeAll(() => applyLanguage('fr'));

describe('convertButtonState', () => {
  it('is not there for a book that is not a PDF', () => {
    expect(convertButtonState('/lib/a.cbz', { status: 'ok' })).toEqual({ visible: false, enabled: false, hint: null });
    expect(convertButtonState('/lib/a.cbr', null).visible).toBe(false);
  });

  it('is disabled, with no reason yet, until the main process answers', () => {
    expect(convertButtonState('/lib/a.pdf', null)).toEqual({ visible: true, enabled: false, hint: null });
    expect(convertButtonState('/lib/A.PDF', null).visible).toBe(true);
  });

  it('is enabled when the main process says the PDF can be converted', () => {
    expect(convertButtonState('/lib/a.pdf', { status: 'ok' })).toEqual({ visible: true, enabled: true, hint: null });
  });

  it('is disabled with the reason the main process gives', () => {
    expect(convertButtonState('/lib/a.pdf', { status: 'unavailable', reason: 'outsideOrganizedFolder' })).toEqual({
      visible: true,
      enabled: false,
      hint: 'Seuls les livres du dossier organisé peuvent être convertis : organisez d’abord ce livre.',
    });
  });

  it('has a distinct hint for every reason', () => {
    const hints = PDF_CONVERSION_UNAVAILABLE.map((reason) => convertButtonState('/lib/a.pdf', { status: 'unavailable', reason }).hint);
    expect(hints.every((hint) => typeof hint === 'string' && hint.length > 0)).toBe(true);
    expect(new Set(hints).size).toBe(hints.length);
  });
});

describe('pageProgressText', () => {
  it('names the page being worked on, never past the last', () => {
    expect(pageProgressText(0, 48)).toBe('Page 1 / 48');
    expect(pageProgressText(11, 48)).toBe('Page 12 / 48');
    expect(pageProgressText(48, 48)).toBe('Page 48 / 48');
  });
});
