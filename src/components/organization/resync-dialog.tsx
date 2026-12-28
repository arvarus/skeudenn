import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirm } from '@/components/confirm-dialog';
import type { ActionDialogProps } from '@/components/organization/simple-run-dialogs';
import { RunDialog, RunReport } from '@/components/run-dialog';
import { Button } from '@/components/ui/button';
import { useOrganizationOffer } from '@/hooks/use-organization-offer';
import { useRunSession } from '@/hooks/use-run-session';
import { useSettings } from '@/hooks/use-settings';
import { settleFailed, type Settled } from '@/lib/run-store';
import type { OrganizationOutcome, ScanFailure, ScanProgress } from '@/shared/library';

/** The end of a resynchronization, its own or one it followed (whose counts it never gets). */
interface Report {
  cancelled: boolean;
  summary: string[];
  problems: string[];
  failures: ScanFailure[];
  failed: number;
}

/** What the dialog shows, kept in the run store: the report, the organization offer still to make, the last refusal. */
interface View {
  report: Report | null;
  /** What the organization did or offers after the run, taken up when the dialog shows the report. */
  offer: OrganizationOutcome | null;
  error: string | null;
}

const INITIAL_VIEW: View = { report: null, offer: null, error: null };

/** Resolves once the resynchronization in progress (started elsewhere) sends its final `done`, or is found over. */
function resyncEnd(): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = window.skeudenn.library.onScanProgress((progress) => {
      if (progress.step && progress.phase === 'done') {
        unsubscribe();
        resolve();
      }
    });
    // It may have ended between the status that sent the dialog following it and this subscription.
    void window.skeudenn.library
      .resyncStatus()
      .catch(() => null)
      .then((status) => {
        if (status) return;
        unsubscribe();
        resolve();
      });
  });
}

/**
 * "Resynchroniser" in the {@link RunDialog}: the steps of the run ("Étape 2/5 : …") over its gauge, a stop
 * through `library.cancelResync()`, then the counts, the files that couldn't be opened and, in `ask` mode, the
 * offer to move the comics added. When a resynchronization is already running as the dialog opens (the one
 * started at launch, or from the sidebar), the dialog follows it instead, stop included, and only says when it
 * is over (its result goes to whoever started it). The run can be sent to the background: the offer to move
 * the comics is then made when the dialog is reopened on the report.
 */
export function ResyncDialog({ onClose }: ActionDialogProps) {
  const { t, i18n } = useTranslation('settings', { keyPrefix: 'library' });
  const { t: tCommon } = useTranslation('common');
  const { settings } = useSettings();
  const session = useRunSession('resync', INITIAL_VIEW, { resync: true });
  const { view, patch } = session;
  const { confirm, dialog: confirmDialog } = useConfirm();
  const offerOrganization = useOrganizationOffer(confirm);

  // Follows a resynchronization already going (once, though StrictMode runs the effect twice), unless the
  // dialog was reopened on a run of its own or on its report.
  const checked = useRef(false);
  const { start, run } = session;
  const reopened = run.running || view.report !== null;
  useEffect(() => {
    if (checked.current) return;
    checked.current = true;
    if (reopened) return;
    void window.skeudenn.library
      .resyncStatus()
      .catch(() => null)
      .then((status: ScanProgress | null) => {
        if (!status) return;
        void start(
          resyncEnd,
          t('resyncRunning'),
          (outcome, current, { stopped }): Settled<View> => {
            const summary = [t('resyncFollowedDone')];
            return {
              view: { ...current, report: { cancelled: stopped, summary, problems: [], failures: [], failed: 0 } },
              outcome: { status: stopped ? 'stopped' : 'done', message: summary.join(' · ') },
            };
          },
          status,
        );
      });
  }, [start, t, reopened]);

  // The offer to move the comics, once per run: it opens a confirmation, so it waits for the dialog.
  const offered = useRef<OrganizationOutcome | null>(null);
  useEffect(() => {
    const offer = view.offer;
    if (!offer || offered.current === offer) return;
    offered.current = offer;
    patch({ offer: null });
    void offerOrganization(offer).then((parts) => {
      if (parts.length === 0) return;
      patch((current) => ({
        ...current,
        report: current.report && { ...current.report, summary: [...current.report.summary, ...parts] },
      }));
    });
  }, [view.offer, patch, offerOrganization]);

  const begin = () => {
    patch({ error: null });
    void session.start(
      () => window.skeudenn.library.resync(),
      t('resyncRunning'),
      (outcome, current): Settled<View> => {
        if (!outcome.ok) return settleFailed(current, tCommon('run.failed'));
        const result = outcome.value;
        if (result.status === 'error') return settleFailed(current, result.message);
        const summary = [t('resyncDone', { added: result.added, removed: result.removed })];
        if (result.nfoWritten > 0) summary.push(t('resyncNfoWritten', { count: result.nfoWritten }));
        if (result.coversExtracted > 0) summary.push(t('resyncCoversExtracted', { count: result.coversExtracted }));
        if (result.unreachable > 0) summary.push(t('resyncUnreachable', { count: result.unreachable }));
        const problems = result.failed > 0 ? [t('resyncFailed', { count: result.failed })] : [];
        return {
          view: {
            ...current,
            error: null,
            offer: result.organization,
            report: { cancelled: result.cancelled, summary, problems, failures: result.failures, failed: result.failed },
          },
          outcome: { status: result.cancelled ? 'stopped' : 'done', message: [...summary, ...problems].join(' · ') },
        };
      },
    );
  };

  const lastResync = settings.lastResyncAt
    ? t('lastResync', { date: new Date(settings.lastResyncAt).toLocaleString(i18n.language) })
    : t('neverResynced');
  const { report, error } = view;

  return (
    <>
      <RunDialog
        title={t('actions.resync.title')}
        description={t('resyncHint')}
        run={run}
        progressLabel={session.label}
        error={error}
        onClose={onClose}
        onBackground={onClose}
        actions={report ? undefined : <Button onClick={begin}>{tCommon('run.start')}</Button>}
      >
        {report ? (
          <RunReport
            cancelled={report.cancelled}
            summary={report.summary}
            problems={report.problems}
            failures={report.failures}
            failureTotal={report.failed}
          />
        ) : (
          <p className="text-sm text-muted-foreground">{lastResync}</p>
        )}
      </RunDialog>
      {confirmDialog}
    </>
  );
}
