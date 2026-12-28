import { AlertCircle, CheckCircle2, CircleSlash, CircleStop, ClipboardCheck, RefreshCw, X, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Progress } from '@/components/ui/progress';
import { resyncStepLabel } from '@/lib/resync-step';
import type { RunOutcomeStatus, RunSession } from '@/lib/run-store';
import { cn } from '@/lib/utils';

const OUTCOME_ICONS: Record<RunOutcomeStatus, LucideIcon> = {
  done: CheckCircle2,
  stopped: CircleSlash,
  failed: AlertCircle,
  review: ClipboardCheck,
};

const iconButtonClass = 'rounded-sm p-0.5 hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none';

/**
 * The sidebar's entry for the run of an Organisation action (`session`, from `useRunSnapshot()`): while a step
 * runs, the action's name, its step ("Step 2/5: …" for a resynchronization, else what it is doing), the gauge
 * and the file in hand, with a stop button; once a step ended with its dialog closed, how it ended ("done",
 * "stopped", "failed", or "ready for review" between the steps of a chained action) with one line of summary,
 * and a cross to dismiss it. Clicking the text asks `onOpen` to reopen the action's dialog on the run's
 * state. `leading` (the expanded panel's synchronize button) comes before the text; the rail
 * (`collapsed`) keeps one icon with the same click and a stop or dismiss button under it.
 */
export function RunPanel({
  session,
  collapsed,
  leading,
  onOpen,
  onStop,
  onDismiss,
}: {
  session: RunSession;
  collapsed: boolean;
  leading?: ReactNode;
  onOpen: () => void;
  onStop: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation(['nav', 'settings']);
  const action = t(`settings:library.actions.${session.action}.title`);
  const { step, outcome } = session;
  const progress = step?.progress ?? null;
  const known = progress !== null && progress.phase === 'importing' && progress.total > 0;

  const headline = step ? action : outcome ? t(`nav:runOutcome.${outcome.status}`, { action }) : action;
  const detail = step
    ? step.stopping
      ? t('nav:syncStopping')
      : progress?.step
        ? resyncStepLabel(progress.step)
        : step.label
    : (outcome?.message ?? '');
  const file = progress?.currentFile.split(/[\\/]/).pop() ?? '';
  const Icon = outcome ? OUTCOME_ICONS[outcome.status] : RefreshCw;
  const failed = outcome?.status === 'failed';
  const openLabel = t('nav:runOpen', { action });
  const stopLabel = t('nav:runStop', { action });

  if (collapsed) {
    return (
      <div role="status" className="flex flex-col items-center gap-1 text-muted-foreground">
        <button
          type="button"
          className={cn(iconButtonClass, failed && 'text-destructive')}
          title={`${headline} · ${detail} · ${openLabel}`}
          aria-label={openLabel}
          onClick={onOpen}
        >
          <Icon className={cn('size-4', step && 'animate-spin')} />
        </button>
        {step ? (
          <button type="button" className={iconButtonClass} title={stopLabel} aria-label={stopLabel} disabled={step.stopping} onClick={onStop}>
            <CircleStop className="size-4" />
          </button>
        ) : (
          <button type="button" className={iconButtonClass} title={t('nav:runDismiss')} aria-label={t('nav:runDismiss')} onClick={onDismiss}>
            <X className="size-4" />
          </button>
        )}
      </div>
    );
  }

  return (
    <div role="status" className="flex flex-col gap-1 px-2 text-xs text-muted-foreground">
      <span className="flex items-start gap-1.5">
        {leading}
        <button
          type="button"
          className="flex min-w-0 flex-1 items-start gap-1.5 rounded-sm text-left hover:bg-accent hover:text-accent-foreground"
          title={openLabel}
          onClick={onOpen}
        >
          {outcome && <Icon className={cn('mt-0.5 size-3.5 shrink-0', failed && 'text-destructive')} />}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={cn('break-words font-medium', failed ? 'text-destructive' : 'text-foreground')}>{headline}</span>
            {detail && <span className="break-words">{detail}</span>}
          </span>
        </button>
        {step ? (
          <button type="button" className={cn(iconButtonClass, 'shrink-0')} title={stopLabel} aria-label={stopLabel} disabled={step.stopping} onClick={onStop}>
            <CircleStop className="size-3.5" />
          </button>
        ) : (
          <button
            type="button"
            className={cn(iconButtonClass, 'shrink-0')}
            title={t('nav:runDismiss')}
            aria-label={t('nav:runDismiss')}
            onClick={onDismiss}
          >
            <X className="size-3.5" />
          </button>
        )}
      </span>
      {known && !step?.stopping && <Progress value={progress.processed} max={progress.total} label={detail} />}
      {known && !step?.stopping && (
        <span className="truncate tabular-nums" title={progress.currentFile}>
          {t('nav:syncCount', { processed: progress.processed, total: progress.total })}
          {file && ` · ${file}`}
        </span>
      )}
    </div>
  );
}
