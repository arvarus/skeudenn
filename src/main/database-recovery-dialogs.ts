import { BrowserWindow, dialog } from 'electron';

import { t } from '../shared/i18n';
import { describeOpenFailure, type RecoveryChoice, type RecoveryDialogs } from './db/database-recovery';

const CHOICES: RecoveryChoice[] = ['retry', 'choose', 'quit'];

/** The native dialogs of the start-up recovery (ADR 0044), modal to `window` while it exists. */
export function recoveryDialogs(window: BrowserWindow | null): RecoveryDialogs {
  const parent = () => (window && !window.isDestroyed() ? window : null);
  const message = (options: Electron.MessageBoxOptions) => {
    const modal = parent();
    return modal ? dialog.showMessageBox(modal, options) : dialog.showMessageBox(options);
  };
  return {
    async ask(failure, rejected) {
      const details = [describeOpenFailure(failure)];
      if (rejected) details.push(`${t('dialogs:databaseRecovery.rejected')}\n${describeOpenFailure(rejected)}`);
      const { response } = await message({
        type: 'error',
        title: t('errors:startup.title'),
        message: t('dialogs:databaseRecovery.message'),
        detail: details.join('\n\n'),
        buttons: [t('dialogs:databaseRecovery.retry'), t('dialogs:databaseRecovery.choose'), t('dialogs:databaseRecovery.quit')],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      return CHOICES[response] ?? 'quit';
    },
    async pickFolder(start) {
      const options: Electron.OpenDialogOptions = {
        title: t('dialogs:chooseDatabaseFolder'),
        properties: ['openDirectory', 'createDirectory'],
        defaultPath: start,
      };
      const modal = parent();
      const { canceled, filePaths } = modal ? await dialog.showOpenDialog(modal, options) : await dialog.showOpenDialog(options);
      return canceled ? null : (filePaths[0] ?? null);
    },
    async confirmCreate(location, others) {
      const details = [t('dialogs:databaseRecovery.createDetail', { fileName: location.fileName, directory: location.directory })];
      if (others.length > 0) details.push(t('dialogs:databaseRecovery.otherFiles', { files: others.slice(0, 10).join(', ') }));
      const { response } = await message({
        type: 'question',
        title: t('errors:startup.title'),
        message: t('dialogs:databaseRecovery.createMessage'),
        detail: details.join('\n\n'),
        buttons: [t('dialogs:databaseRecovery.create'), t('dialogs:databaseRecovery.cancel')],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      return response === 0;
    },
  };
}
