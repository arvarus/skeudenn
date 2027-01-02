import { memo, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useSettings } from '@/hooks/use-settings';
import { useActiveUser } from '@/hooks/use-users';
import { onUserChoiceDone, userChoiceDone } from '@/lib/user-choice';
import type { MissingBook, MissingFiles } from '@/shared/library';

// One request at a time, shared: React mounts a component twice in development, and the result is handed
// out once, so both mounts await the same answer and only the one still mounted shows it.
let taking: Promise<MissingFiles | null> | null = null;
function takeMissingFiles(): Promise<MissingFiles | null> {
  taking ??= window.skeudenn.library.takeMissingFiles().finally(() => {
    taking = null;
  });
  return taking;
}

/**
 * Offers to remove from the library the books whose file the check at start-up didn't find (ADR 0039):
 * the deleted ones ticked, the inaccessible ones listed apart and not ticked. Takes the result when the
 * main process announces it, or when the window starts after it; waits for the startup choice of user.
 * Closing it removes nothing: the books are offered again at the next start.
 */
export function MissingFilesDialog() {
  const [missing, setMissing] = useState<MissingFiles | null>(null);
  const askUser = useSettings().settings.askUserOnStartup;
  const chosen = useSyncExternalStore(onUserChoiceDone, userChoiceDone);
  const waiting = askUser && !chosen;
  const userId = useActiveUser()?.id;

  // Taken once the user is chosen, and again after a switch: each is offered the missing books they see.
  useEffect(() => {
    if (waiting) return;
    let mounted = true;
    const take = async () => {
      const result = await takeMissingFiles();
      if (mounted && result) setMissing(result);
    };
    void take();
    const unsubscribe = window.skeudenn.library.onMissingFiles(() => void take());
    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [waiting, userId]);

  if (!missing || waiting) return null;
  return <MissingFilesChoice key={missing.token} missing={missing} onClose={() => setMissing(null)} />;
}

function MissingFilesChoice({ missing, onClose }: { missing: MissingFiles; onClose: () => void }) {
  const { t } = useTranslation(['library', 'common']);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(
    () => new Set(missing.books.filter((book) => book.kind === 'deleted').map((book) => book.id)),
  );
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once removed, when some books were kept and the user is to be told.
  const [report, setReport] = useState<{ removed: number; kept: number } | null>(null);

  const tick = useCallback((ids: string[], checked: boolean) => {
    setTicked((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const remove = async () => {
    setRemoving(true);
    setError(null);
    const result = await window.skeudenn.library
      .removeMissingFiles(missing.token, [...ticked])
      .catch(() => ({ status: 'error' as const, message: t('library:missingFailed') }));
    setRemoving(false);
    if (result.status === 'error') setError(result.message);
    if (result.status !== 'ok') return;
    if (result.kept > 0) setReport(result);
    else onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !removing && onClose()}
      title={t('library:missingTitle')}
      description={report ? undefined : t('library:missingIntro')}
      closeOnOutsideClick={false}
    >
      {report ? (
        <>
          <p className="text-sm">
            {t('library:missingRemoved', { count: report.removed })} {t('library:missingKept', { count: report.kept })}
          </p>
          <div className="flex justify-end">
            <Button onClick={onClose}>{t('common:close')}</Button>
          </div>
        </>
      ) : (
        <>
          <div className="flex min-h-0 flex-col gap-4 overflow-auto">
            {(['deleted', 'inaccessible'] as const).map((kind) => {
              const books = missing.books.filter((book) => book.kind === kind);
              if (books.length === 0) return null;
              return (
                <Group
                  key={kind}
                  title={t(kind === 'deleted' ? 'library:missingDeleted' : 'library:missingInaccessible', {
                    count: books.length,
                  })}
                  hint={t(kind === 'deleted' ? 'library:missingDeletedHint' : 'library:missingInaccessibleHint')}
                  books={books}
                  ticked={ticked}
                  disabled={removing}
                  onTick={tick}
                />
              );
            })}
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={removing} onClick={onClose}>
              {t('library:missingKeep')}
            </Button>
            <Button variant="destructive" disabled={removing || ticked.size === 0} onClick={() => void remove()}>
              {t('library:missingRemove', { count: ticked.size })}
            </Button>
          </div>
        </>
      )}
    </Dialog>
  );
}

function Group({
  title,
  hint,
  books,
  ticked,
  disabled,
  onTick,
}: {
  title: string;
  hint: string;
  books: MissingBook[];
  ticked: ReadonlySet<string>;
  disabled: boolean;
  onTick: (ids: string[], checked: boolean) => void;
}) {
  const { t } = useTranslation('library');
  const count = books.filter((book) => ticked.has(book.id)).length;
  return (
    <fieldset className="flex flex-col gap-1.5 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{title}</legend>
      <p className="text-sm text-muted-foreground">{hint}</p>
      <label className="flex items-center gap-2 text-sm font-medium">
        <input
          type="checkbox"
          checked={count === books.length}
          ref={(box) => {
            if (box) box.indeterminate = count > 0 && count < books.length;
          }}
          disabled={disabled}
          onChange={(event) =>
            onTick(
              books.map((book) => book.id),
              event.target.checked,
            )
          }
        />
        {t('missingSelectAll')}
      </label>
      <ul className="flex flex-col gap-1">
        {books.map((book) => (
          <BookLine key={book.id} book={book} checked={ticked.has(book.id)} disabled={disabled} onTick={onTick} />
        ))}
      </ul>
    </fieldset>
  );
}

// Memoized, and left unpainted while out of view: an unplugged drive can list thousands of books.
const BookLine = memo(function BookLine({
  book,
  checked,
  disabled,
  onTick,
}: {
  book: MissingBook;
  checked: boolean;
  disabled: boolean;
  onTick: (ids: string[], checked: boolean) => void;
}) {
  return (
    <li className="[contain-intrinsic-size:auto_2.5rem] [content-visibility:auto]">
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          className="mt-1"
          checked={checked}
          disabled={disabled}
          onChange={(event) => onTick([book.id], event.target.checked)}
        />
        <span className="flex min-w-0 flex-col">
          <span className="truncate">{book.title}</span>
          <span className="truncate text-xs text-muted-foreground" title={book.path}>
            {book.path}
          </span>
        </span>
      </label>
    </li>
  );
});
