import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import type { ActionDialogProps } from '@/components/organization/simple-run-dialogs';
import { RunDialog, RunReport } from '@/components/run-dialog';
import { SETTINGS_SELECT_CLASS } from '@/components/settings-section';
import { Button } from '@/components/ui/button';
import { useRunSession } from '@/hooks/use-run-session';
import { settleFailed, type Settled } from '@/lib/run-store';
import type { MergeFolder } from '@/shared/library';

/** Where the dialog is: choosing the folder, confirming what the analysis found, or at the end. */
type Stage =
  | { name: 'choose' }
  | { name: 'found'; token: string; matched: number; unmatched: number; ambiguous: number; missing: number }
  | { name: 'report'; cancelled: boolean; summary: string[] };

/** What the dialog shows, kept in the run store. */
interface View {
  /** The old folders, null until listed; kept so that a refused or failed step can be started again. */
  folders: MergeFolder[] | null;
  selected: string;
  stage: Stage;
  error: string | null;
}

const INITIAL_VIEW: View = { folders: null, selected: '', stage: { name: 'choose' }, error: null };

/**
 * "Fusionner un dossier copié": the user picks an old library folder, the analysis says how many of its books
 * have a copy in the organized folder, then the merge moves what is personal to the copies. The renderer only
 * ever names the folder by its id and the analysis by its token.
 */
export function MergeFolderDialog({ onClose }: ActionDialogProps) {
  const { t } = useTranslation('settings', { keyPrefix: 'library' });
  const { t: tCommon } = useTranslation('common');
  const session = useRunSession('mergeFolder', INITIAL_VIEW);
  const { folders, selected, stage, error } = session.view;

  useEffect(() => {
    // Listed once, when the dialog opens, unless it was reopened further on.
    if (folders || error || session.run.running) return;
    let open = true;
    window.skeudenn.library
      .listMergeFolders()
      .then((answer) => {
        if (!open) return;
        if (answer.status === 'error') session.patch({ error: answer.message });
        else session.patch({ folders: answer.folders, selected: answer.folders[0]?.id ?? '' });
      })
      .catch(() => open && session.patch({ error: tCommon('run.failed') }));
    return () => {
      open = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const analyze = (folderId: string) => {
    session.patch({ error: null });
    void session.start(
      () => window.skeudenn.library.analyzeMerge(folderId),
      t('mergeFolderAnalyzing'),
      (outcome, view): Settled<View> => {
        if (!outcome.ok) return settleFailed(view, tCommon('run.failed'));
        const answer = outcome.value;
        if (answer.status === 'error') return settleFailed(view, answer.message);
        const { token, matched, unmatched, ambiguous, missing } = answer;
        return {
          view: { ...view, stage: { name: 'found', token, matched, unmatched, ambiguous, missing } },
          outcome: { status: 'review', message: t('mergeFolderMatched', { count: matched }) },
        };
      },
    );
  };

  const merge = (token: string) => {
    session.patch({ error: null });
    void session.start(
      () => window.skeudenn.library.mergeFolder(token),
      t('mergeFolderRunning'),
      (outcome, view): Settled<View> => {
        // The token is spent: the folder has to be analyzed again.
        const again: View = { ...view, stage: { name: 'choose' } };
        if (!outcome.ok) return settleFailed(again, tCommon('run.failed'));
        const answer = outcome.value;
        if (answer.status === 'error') return settleFailed(again, answer.message);
        const summary = [t('mergeFolderDone', { count: answer.merged })];
        if (answer.remaining > 0) summary.push(t('mergeFolderRemaining', { count: answer.remaining }));
        if (answer.unwatched) summary.push(t('mergeFolderUnwatched'));
        if (answer.stillWalked) summary.push(t('mergeFolderStillWalked'));
        if (answer.compactionFailed) summary.push(t('mergeFolderNotCompacted'));
        return {
          view: { ...view, stage: { name: 'report', cancelled: answer.cancelled, summary } },
          outcome: { status: answer.cancelled ? 'stopped' : 'done', message: summary.join(' · ') },
        };
      },
    );
  };

  return (
    <RunDialog
      title={t('actions.mergeFolder.title')}
      description={t('mergeFolderHint')}
      run={session.run}
      progressLabel={session.label}
      error={error}
      onClose={onClose}
      onBackground={onClose}
      actions={
        stage.name === 'choose' && selected ? (
          <Button onClick={() => analyze(selected)}>{t('mergeFolderAnalyze')}</Button>
        ) : stage.name === 'found' && stage.matched > 0 ? (
          <Button onClick={() => merge(stage.token)}>{t('mergeFolderAction')}</Button>
        ) : undefined
      }
    >
      {stage.name === 'choose' &&
        (folders === null ? (
          !error && <p className="text-sm text-muted-foreground">{tCommon('run.counting')}</p>
        ) : folders.length === 0 ? (
          <p className="text-sm">{t('mergeFolderNone')}</p>
        ) : (
          <label className="flex flex-col gap-1 text-sm">
            {t('mergeFolderSelect')}
            <select
              className={SETTINGS_SELECT_CLASS}
              value={selected}
              onChange={(event) => session.patch({ selected: event.target.value })}
            >
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {t('mergeFolderOption', { path: folder.path, count: folder.books })}
                </option>
              ))}
            </select>
          </label>
        ))}
      {stage.name === 'found' && (
        <div className="flex flex-col gap-2 text-sm">
          <p>{stage.matched > 0 ? t('mergeFolderMatched', { count: stage.matched }) : t('mergeFolderNothing')}</p>
          {stage.unmatched > 0 && <p>{t('mergeFolderUnmatched', { count: stage.unmatched })}</p>}
          {stage.ambiguous > 0 && <p>{t('mergeFolderAmbiguous', { count: stage.ambiguous })}</p>}
          {stage.missing > 0 && <p>{t('mergeFolderMissing', { count: stage.missing })}</p>}
        </div>
      )}
      {stage.name === 'report' && <RunReport cancelled={stage.cancelled} summary={stage.summary} />}
    </RunDialog>
  );
}
