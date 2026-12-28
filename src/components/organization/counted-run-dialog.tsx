import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { RunDialog, RunReport } from '@/components/run-dialog';
import { Button } from '@/components/ui/button';
import { useRunSession } from '@/hooks/use-run-session';
import { settleFailed, type RunAction } from '@/lib/run-store';

/** A refusal of the main process (organization off, folder unreachable, another run going on), translated there. */
type Refusal = { status: 'error'; message: string };

/** What the intro says once the count is known, and whether there is anything to run. */
export interface CountedIntro {
  text: string;
  /** False when there is nothing to do: the text says so and no start button is offered. */
  ready: boolean;
}

/** The lines of the report, see `RunReport`. */
export interface CountedReport {
  summary: string[];
  problems?: string[];
}

/** What the dialog shows, kept in the run store: the count's intro, the result of the run, and the last refusal. */
interface CountedView<R> {
  counted: CountedIntro | null;
  result: R | null;
  error: string | null;
}

/** Where every counted dialog starts. */
const INITIAL_VIEW: CountedView<never> = { counted: null, result: null, error: null };

/**
 * A one-step action of Paramètres › Organisation in the {@link RunDialog}: `count` is asked when the dialog
 * opens and `intro` turns its answer into the line under the description ("12 comics will be moved to …"),
 * then the `startLabel` button runs `start`, stoppable, and the dialog ends on the report `report` gives
 * (plus "stopped before the end" when the run was cancelled). A refusal of either call is shown instead.
 * The run can be sent to the background: its state is the store's (`action` names it), so the dialog, once
 * reopened, finds the count, the run's progress or its report.
 */
export function CountedRunDialog<C extends { status: 'ok' }, R extends { status: 'ok'; cancelled: boolean }>({
  action,
  title,
  description,
  count,
  intro,
  startLabel,
  progressLabel,
  start,
  report,
  onClose,
}: {
  action: RunAction;
  title: string;
  description: string;
  count: () => Promise<C | Refusal>;
  intro: (count: C) => CountedIntro;
  startLabel: string;
  progressLabel: string;
  start: () => Promise<R | Refusal>;
  report: (result: R) => CountedReport;
  onClose: () => void;
}) {
  const { t } = useTranslation('common');
  const session = useRunSession<CountedView<R>>(action, INITIAL_VIEW as CountedView<R>);
  const { view, patch } = session;

  useEffect(() => {
    // Counted once, when the dialog opens, unless it was reopened on a count, a run or a report.
    if (view.counted || view.result || view.error || session.run.running) return;
    let open = true;
    count()
      .then((answer) => {
        if (!open) return;
        if (answer.status === 'error') patch({ error: (answer as Refusal).message });
        else patch({ counted: intro(answer as C) });
      })
      .catch(() => open && patch({ error: t('run.failed') }));
    return () => {
      open = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const begin = () => {
    patch({ error: null });
    void session.start(start, progressLabel, (outcome, current) => {
      if (!outcome.ok) return settleFailed(current, t('run.failed'));
      const answer = outcome.value;
      if (answer.status === 'error') return settleFailed(current, (answer as Refusal).message);
      const lines = report(answer as R);
      return {
        view: { ...current, result: answer as R, error: null },
        outcome: {
          status: (answer as R).cancelled ? 'stopped' : 'done',
          message: [...lines.summary, ...(lines.problems ?? [])].join(' · '),
        },
      };
    });
  };

  const { counted, result, error } = view;
  const lines = result ? report(result) : null;

  return (
    <RunDialog
      title={title}
      description={description}
      run={session.run}
      progressLabel={session.label}
      error={error}
      onClose={onClose}
      onBackground={onClose}
      actions={!result && counted?.ready ? <Button onClick={begin}>{startLabel}</Button> : undefined}
    >
      {result && lines ? (
        <RunReport cancelled={result.cancelled} summary={lines.summary} problems={lines.problems} />
      ) : counted ? (
        <p className="text-sm">{counted.text}</p>
      ) : (
        !error && <p className="text-sm text-muted-foreground">{t('run.counting')}</p>
      )}
    </RunDialog>
  );
}
