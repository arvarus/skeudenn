import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { RunDialog, RunReport } from '@/components/run-dialog';
import { Button } from '@/components/ui/button';
import { useRun } from '@/hooks/use-run';
import { pageProgressText } from '@/lib/pdf-conversion';
import type { LibraryEntry } from '@/shared/library';

/** Where the window is: reading the PDF, what that found, or the end of the conversion. */
type Stage =
  | { name: 'checking' }
  | { name: 'convertible'; pageCount: number }
  | { name: 'unsupported'; unsupportedPages: number; atLeast: boolean; oversized: boolean }
  | { name: 'stopped' }
  | { name: 'failed' }
  | { name: 'report'; cancelled: boolean; pageCount: number };

/**
 * "Convertir en CBZ…" for a PDF book (ADR 0033), in the {@link RunDialog}. It reads the whole PDF as soon as
 * it opens (page by page, stoppable) to know whether it is a pure scan: if not, it says so and offers
 * nothing; if so, it shows the page count and a "Convertir" button, which writes the CBZ (page by page,
 * stoppable). No option: the images are copied as they are. `onConverted` is called when the window closes
 * after a conversion, since the book then is another file (the edit window it was opened from shows the old one).
 */
export function ConvertPdfDialog({
  entry,
  onClose,
  onConverted,
}: {
  entry: LibraryEntry;
  onClose: () => void;
  onConverted: () => void;
}) {
  const { t } = useTranslation(['bookEdit', 'errors', 'common']);
  const run = useRun();
  const [stage, setStage] = useState<Stage>({ name: 'checking' });
  const [phase, setPhase] = useState<'checking' | 'converting'>('checking');
  const [error, setError] = useState<string | null>(null);
  const started = useRef(false);

  const check = async () => {
    setError(null);
    setPhase('checking');
    setStage({ name: 'checking' });
    try {
      const answer = await run.start(() => window.skeudenn.library.analyzePdf(entry.id));
      if (answer.status === 'convertible') setStage({ name: 'convertible', pageCount: answer.pageCount });
      else if (answer.status === 'unsupported') setStage({
          name: 'unsupported',
          unsupportedPages: answer.unsupportedPages,
          atLeast: answer.unsupportedAtLeast,
          oversized: answer.oversized,
        });
      else if (answer.status === 'cancelled') setStage({ name: 'stopped' });
      else {
        setError(answer.message);
        setStage({ name: 'failed' });
      }
    } catch {
      setError(t('common:run.failed'));
      setStage({ name: 'failed' });
    }
  };

  const convert = async () => {
    setError(null);
    setPhase('converting');
    try {
      const answer = await run.start(() => window.skeudenn.library.convertPdf(entry.id));
      if (answer.status === 'ok') setStage({ name: 'report', cancelled: false, pageCount: answer.pageCount });
      else if (answer.status === 'cancelled') setStage({ name: 'report', cancelled: true, pageCount: 0 });
      else setError(answer.message);
    } catch {
      setError(t('common:run.failed'));
    }
  };

  // The PDF is read once, when the window opens (the ref keeps a second mount of development mode from starting it again).
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const converted = stage.name === 'report' && !stage.cancelled;

  return (
    <RunDialog
      title={t('bookEdit:pdf.title')}
      description={t('bookEdit:pdf.description')}
      run={run}
      progressLabel={phase === 'checking' ? t('bookEdit:pdf.checking') : t('bookEdit:pdf.converting')}
      progressCount={(progress) => pageProgressText(progress.processed, progress.total)}
      error={error}
      onClose={() => {
        if (converted) onConverted();
        onClose();
      }}
      actions={
        stage.name === 'convertible' ? (
          <Button onClick={() => void convert()}>{t('bookEdit:pdf.convert')}</Button>
        ) : stage.name === 'stopped' || stage.name === 'failed' ? (
          <Button onClick={() => void check()}>{t('bookEdit:pdf.analyzeAgain')}</Button>
        ) : undefined
      }
    >
      {stage.name === 'checking' && <p className="text-sm text-muted-foreground">{t('bookEdit:pdf.checking')}</p>}
      {stage.name === 'convertible' && <p className="text-sm">{t('bookEdit:pdf.convertible', { count: stage.pageCount })}</p>}
      {stage.name === 'unsupported' && (
        <div className="flex flex-col gap-1">
          <p className="text-sm">{t('errors:pdfConversion.unsupported')}</p>
          {stage.unsupportedPages > 0 && (
            <p className="text-sm text-muted-foreground">
              {t(stage.atLeast ? 'bookEdit:pdf.unsupportedPagesAtLeast' : 'bookEdit:pdf.unsupportedPages', { count: stage.unsupportedPages })}
            </p>
          )}
          {stage.oversized && <p className="text-sm text-muted-foreground">{t('bookEdit:pdf.oversized')}</p>}
        </div>
      )}
      {stage.name === 'stopped' && <p className="text-sm">{t('bookEdit:pdf.checkStopped')}</p>}
      {stage.name === 'report' && (
        <RunReport
          cancelled={stage.cancelled}
          summary={[stage.cancelled ? t('bookEdit:pdf.notChanged') : t('bookEdit:pdf.done', { count: stage.pageCount })]}
        />
      )}
    </RunDialog>
  );
}
