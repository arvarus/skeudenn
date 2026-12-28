import { useTranslation } from 'react-i18next';

import type { ActionDialogProps } from '@/components/organization/simple-run-dialogs';
import { RunDialog, RunReport } from '@/components/run-dialog';
import { Button } from '@/components/ui/button';
import { useRunSession } from '@/hooks/use-run-session';
import { settleFailed, type Settled } from '@/lib/run-store';

/** Where the dialog is: before the check, after it (with the books found), or at the end of either step. */
type Stage =
  | { name: 'intro' }
  | { name: 'found'; count: number }
  | { name: 'report'; cancelled: boolean; summary: string[]; problems: string[] };

/** What the dialog shows, kept in the run store. */
interface View {
  stage: Stage;
  error: string | null;
}

const INITIAL_VIEW: View = { stage: { name: 'intro' }, error: null };

/**
 * "Réparer les CBZ Deflate64", in two runs inside the same {@link RunDialog}: the check (it opens every CBZ
 * of the library) says how many use the Deflate64 compression, then the conversion rewrites them. Both
 * can be stopped or sent to the background; a stopped check offers nothing to convert, and a check that
 * ends in the background leaves the dialog on its count (the sidebar says it is ready), which reopening shows.
 */
export function Deflate64Dialog({ onClose }: ActionDialogProps) {
  const { t } = useTranslation('settings', { keyPrefix: 'library' });
  const { t: tCommon } = useTranslation('common');
  const session = useRunSession('convertDeflate64', INITIAL_VIEW);
  const { stage, error } = session.view;

  const check = () => {
    session.patch({ error: null });
    void session.start(
      () => window.skeudenn.library.countDeflate64(),
      t('convertDeflate64Checking'),
      (outcome, view): Settled<View> => {
        if (!outcome.ok) return settleFailed(view, tCommon('run.failed'));
        const answer = outcome.value;
        if (answer.status === 'error') return settleFailed(view, answer.message);
        if (answer.status === 'cancelled') {
          const summary = [t('convertDeflate64CheckStopped')];
          return {
            view: { ...view, stage: { name: 'report', cancelled: true, summary, problems: [] } },
            outcome: { status: 'stopped', message: summary.join(' · ') },
          };
        }
        if (answer.count === 0) {
          const summary = [t('convertDeflate64None')];
          return {
            view: { ...view, stage: { name: 'report', cancelled: false, summary, problems: [] } },
            outcome: { status: 'done', message: summary.join(' · ') },
          };
        }
        return {
          view: { ...view, stage: { name: 'found', count: answer.count } },
          outcome: { status: 'review', message: t('convertDeflate64Found', { count: answer.count }) },
        };
      },
    );
  };

  const convert = () => {
    session.patch({ error: null });
    void session.start(
      () => window.skeudenn.library.convertDeflate64(),
      t('convertDeflate64Running'),
      (outcome, view): Settled<View> => {
        if (!outcome.ok) return settleFailed(view, tCommon('run.failed'));
        const answer = outcome.value;
        if (answer.status === 'error') return settleFailed(view, answer.message);
        const summary = [t('convertDeflate64Done', { count: answer.converted })];
        const problems = answer.failed > 0 ? [t('convertDeflate64Failed', { count: answer.failed })] : [];
        return {
          view: { ...view, stage: { name: 'report', cancelled: answer.cancelled, summary, problems } },
          outcome: { status: answer.cancelled ? 'stopped' : 'done', message: [...summary, ...problems].join(' · ') },
        };
      },
    );
  };

  return (
    <RunDialog
      title={t('actions.convertDeflate64.title')}
      description={t('convertDeflate64Hint')}
      run={session.run}
      progressLabel={session.label}
      error={error}
      onClose={onClose}
      onBackground={onClose}
      actions={
        stage.name === 'intro' ? (
          <Button onClick={check}>{t('convertDeflate64Check')}</Button>
        ) : stage.name === 'found' ? (
          <Button onClick={convert}>{t('convertDeflate64Action')}</Button>
        ) : undefined
      }
    >
      {stage.name === 'intro' && <p className="text-sm">{t('convertDeflate64CheckIntro')}</p>}
      {stage.name === 'found' && <p className="text-sm">{t('convertDeflate64Found', { count: stage.count })}</p>}
      {stage.name === 'report' && <RunReport cancelled={stage.cancelled} summary={stage.summary} problems={stage.problems} />}
    </RunDialog>
  );
}
