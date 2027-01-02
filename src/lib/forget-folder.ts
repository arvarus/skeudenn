/**
 * The confirmation asked before forgetting a library folder.
 * @module
 */
import { t } from '@/shared/i18n';

/** A watched folder of Paramètres › Bibliothèque, or one listed under "Folders to locate". */
export type ForgottenFolderKind = 'watched' | 'unlinked';

/**
 * Whether to go on forgetting a folder: at once when no book would disappear from the user's library
 * (`count` is 0), else after they confirm.
 */
export async function confirmForgetFolder(
  kind: ForgottenFolderKind,
  count: number,
  confirm: (options: { title: string; message: string; action: string }) => Promise<boolean>,
): Promise<boolean> {
  if (count === 0) return true;
  return confirm(
    kind === 'watched'
      ? {
          title: t('settings:library.forgetTitle'),
          message: t('settings:library.forgetMessage', { count }),
          action: t('settings:library.forgetAction'),
        }
      : {
          title: t('settings:library.removeUnlinkedTitle'),
          message: t('settings:library.removeUnlinkedMessage', { count }),
          action: t('settings:library.removeUnlinkedAction'),
        },
  );
}
