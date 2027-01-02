import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyLanguage } from '@/shared/i18n';
import { confirmForgetFolder } from './forget-folder';

describe('confirmForgetFolder', () => {
  afterEach(() => applyLanguage('en'));

  it('goes on without asking when no book would disappear', async () => {
    const confirm = vi.fn();

    expect(await confirmForgetFolder('watched', 0, confirm)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('asks with the number of books, and returns the answer', async () => {
    const confirm = vi.fn().mockResolvedValue(false);

    expect(await confirmForgetFolder('watched', 1, confirm)).toBe(false);
    expect(confirm.mock.calls[0][0].message).toMatch(/^1 book will disappear.*add the folder again to bring it back/);

    applyLanguage('fr');
    await confirmForgetFolder('unlinked', 3, confirm);
    expect(confirm.mock.calls[1][0]).toMatchObject({ title: 'Retirer ce dossier de la liste ?', action: 'Retirer' });
    expect(confirm.mock.calls[1][0].message).toMatch(/^3 livres vont disparaître.*au même chemin/);
  });
});
