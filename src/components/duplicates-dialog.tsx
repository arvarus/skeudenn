import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { RunDialog, RunReport } from '@/components/run-dialog';
import { Button } from '@/components/ui/button';
import { useRunSession } from '@/hooks/use-run-session';
import { duplicateGroupKey, duplicateGroups, rememberIgnoredGroups } from '@/lib/library-editions';
import { settleFailed, type Settled } from '@/lib/run-store';
import { useSettings } from '@/hooks/use-settings';
import { comicFormat } from '@/shared/comic';
import { MAX_IGNORED_DUPLICATES } from '@/shared/settings';
import { formatFileSize } from '@/lib/utils';
import type { LibraryEntry } from '@/shared/library';

/** Marks a group where nothing is removed. */
const KEEP_ALL = '';

/** The end of the dialog: what was removed or remembered, and what went wrong. */
interface Report {
  cancelled: boolean;
  summary: string[];
  problems: string[];
}

/** What the dialog shows, kept in the run store: the groups found, those already kept before, the report and the last refusal. */
interface View {
  groups: LibraryEntry[][] | null;
  /** The keys of the groups the user had left on "Keep all" in an earlier search, fixed with the groups: keeping a group must not make it vanish under the cursor. */
  ignored: ReadonlySet<string>;
  report: Report | null;
  error: string | null;
}

const INITIAL_VIEW: View = { groups: null, ignored: new Set(), report: null, error: null };

/**
 * Finds the books held as several files of the same format, in the {@link RunDialog}: "Rechercher" looks
 * through `entries` (`duplicateGroups()`), then the user picks, for each group, the file to keep, and the
 * others leave the library (`library.removeMany()`, with its progress and a stop). A tick box also moves
 * their files to the system trash (off by default). The groups are fixed when found, so removing entries
 * doesn't reshuffle what is on screen. A group left on "Keep all" is remembered (`ignoredDuplicates`) and
 * not offered again, unless the user ticks "show the groups already kept". Both runs can be sent to the
 * background; a search that ends there leaves the dialog on its groups (the sidebar says it is ready for
 * review), which reopening shows.
 */
export function DuplicatesDialog({ entries, onClose }: { entries: readonly LibraryEntry[]; onClose: () => void }) {
  const { t } = useTranslation(['library', 'settings', 'common']);
  const { settings, update } = useSettings();
  const session = useRunSession('duplicates', INITIAL_VIEW);
  const { groups, ignored, report, error } = session.view;
  const [showIgnored, setShowIgnored] = useState(false);
  // The file the user picked in each group, by index; a group without a pick keeps its first file (or all of
  // them when it was already kept before, KEEP_ALL).
  const [picked, setPicked] = useState<Record<number, string>>({});
  const [deleteFiles, setDeleteFiles] = useState(false);

  const isIgnored = (group: LibraryEntry[]) => ignored.has(duplicateGroupKey(group));
  const found = groups ?? [];
  const kept = found.map((group, index) => picked[index] ?? (isIgnored(group) ? KEEP_ALL : group[0].id));
  const ignoredCount = found.filter(isIgnored).length;
  const shown = found.map((group, index) => ({ group, index })).filter(({ group }) => showIgnored || !isIgnored(group));
  const toRemove = shown.flatMap(({ group, index }) =>
    kept[index] === KEEP_ALL ? [] : group.filter((entry) => entry.id !== kept[index]),
  );
  const newlyKept = shown.filter(({ group, index }) => kept[index] === KEEP_ALL && !isIgnored(group));

  const search = () => {
    session.patch({ error: null });
    const before = new Set(settings.ignoredDuplicates);
    void session.start(
      async () => duplicateGroups(entries),
      t('library:duplicatesSearching'),
      (outcome, view): Settled<View> => {
        if (!outcome.ok) return settleFailed(view, t('library:duplicatesFailed'));
        const result = outcome.value;
        if (result.length === 0) {
          const summary = [t('library:duplicatesNone')];
          return {
            view: { ...view, report: { cancelled: false, summary, problems: [] } },
            outcome: { status: 'done', message: summary.join(' · ') },
          };
        }
        const fresh = result.filter((group) => !before.has(duplicateGroupKey(group))).length;
        return {
          view: { ...view, groups: result, ignored: before },
          outcome: { status: 'review', message: t('library:duplicatesIntro', { count: fresh }) },
        };
      },
    );
  };

  const apply = () => {
    session.patch({ error: null });
    const remembered: string[] = [];
    if (newlyKept.length > 0) {
      update(
        'ignoredDuplicates',
        rememberIgnoredGroups(
          settings.ignoredDuplicates,
          newlyKept.map(({ group }) => group),
          MAX_IGNORED_DUPLICATES,
        ),
      );
      remembered.push(t('library:duplicatesRemembered', { count: newlyKept.length }));
    }
    if (toRemove.length === 0) {
      session.patch({ report: { cancelled: false, summary: remembered, problems: [] } });
      return;
    }
    void session.start(
      () =>
        window.skeudenn.library.removeMany(
          toRemove.map((entry) => entry.id),
          deleteFiles,
        ),
      t('library:duplicatesRemoving'),
      (outcome, view): Settled<View> => {
        if (!outcome.ok) return settleFailed(view, t('library:duplicatesFailed'));
        const result = outcome.value;
        if (result.status === 'error') return settleFailed(view, result.message);
        const done: Report = {
          cancelled: result.cancelled,
          summary: [t('library:duplicatesRemoved', { count: result.removed }), ...remembered],
          problems: result.filesFailed > 0 ? [t('library:duplicatesFilesFailed', { count: result.filesFailed })] : [],
        };
        return {
          view: { ...view, report: done },
          outcome: { status: result.cancelled ? 'stopped' : 'done', message: [...done.summary, ...done.problems].join(' · ') },
        };
      },
    );
  };

  const choosing = groups !== null && !report;

  return (
    <RunDialog
      title={t('library:duplicatesTitle')}
      description={t('settings:library.duplicatesHint')}
      run={session.run}
      progressLabel={session.label}
      error={error}
      onClose={onClose}
      onBackground={onClose}
      actions={
        report ? undefined : groups === null ? (
          <Button onClick={search}>{t('library:duplicatesSearch')}</Button>
        ) : (
          <Button onClick={apply} disabled={toRemove.length === 0 && newlyKept.length === 0}>
            {toRemove.length > 0 ? t('library:duplicatesApply', { count: toRemove.length }) : t('library:duplicatesRemember')}
          </Button>
        )
      }
    >
      {report && <RunReport cancelled={report.cancelled} summary={report.summary} problems={report.problems} />}
      {choosing && (
        <div className="flex flex-col gap-4">
          <p className="text-sm">{t('library:duplicatesIntro', { count: shown.length })}</p>
          {shown.length === 0 && <p className="text-sm text-muted-foreground">{t('library:duplicatesAllKept')}</p>}
          {shown.map(({ group, index }) => (
            <fieldset key={group[0].id} className="flex flex-col gap-1.5 rounded-md border p-3">
              <legend className="px-1 text-sm font-medium">
                {group[0].title} · {comicFormat(group[0].path)?.toUpperCase()}
              </legend>
              {group.map((entry) => (
                <label key={entry.id} className="flex items-start gap-2 text-sm">
                  <input
                    type="radio"
                    name={`keep-${index}`}
                    className="mt-1"
                    checked={kept[index] === entry.id}
                    onChange={() => setPicked({ ...picked, [index]: entry.id })}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate" title={entry.path}>
                      {entry.path}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {t('library:duplicateDetails', {
                        pages: entry.pageCount,
                        size: formatFileSize(entry.fileSize),
                      })}
                    </span>
                  </span>
                </label>
              ))}
              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                <input
                  type="radio"
                  name={`keep-${index}`}
                  checked={kept[index] === KEEP_ALL}
                  onChange={() => setPicked({ ...picked, [index]: KEEP_ALL })}
                />
                {t('library:duplicatesKeepAll')}
              </label>
            </fieldset>
          ))}
          {ignoredCount > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={showIgnored} onChange={(event) => setShowIgnored(event.target.checked)} />
              {t('library:duplicatesShowKept', { count: ignoredCount })}
            </label>
          )}
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={deleteFiles} onChange={(event) => setDeleteFiles(event.target.checked)} />
            {t('library:duplicatesDeleteFiles')}
          </label>
        </div>
      )}
    </RunDialog>
  );
}
