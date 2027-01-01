import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Warns, above the whole app, that the database can't be reached (a network share that dropped, ADR 0042). */
export function DatabaseBanner() {
  const { t } = useTranslation();
  const [available, setAvailable] = useState(true);

  useEffect(() => {
    // A push received before the answer is newer than it.
    let pushed = false;
    const unsubscribe = window.skeudenn.database.onAvailability((next) => {
      pushed = true;
      setAvailable(next);
    });
    void window.skeudenn.database.isAvailable().then(
      (next) => {
        if (!pushed) setAvailable(next);
      },
      () => undefined,
    );
    return unsubscribe;
  }, []);

  if (available) return null;
  return (
    <div role="alert" className="bg-destructive px-4 py-2 text-center text-sm text-white">
      {t('databaseUnavailable')}
    </div>
  );
}
