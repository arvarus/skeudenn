import { FolderOpen } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingCheckbox } from '@/components/setting-checkbox';
import { SettingsSection } from '@/components/settings-section';
import { Button } from '@/components/ui/button';
import type { DebugModeState } from '@/shared/debug';

/** The debug mode of the "À propos" page: the box (for the whole installation) and the logs folder button. */
export function DebugSection() {
  const { t } = useTranslation('settings', { keyPrefix: 'about' });
  const [state, setState] = useState<DebugModeState | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void window.skeudenn.debug.getState().then((result) => {
      if (!cancelled) setState(result);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const change = async (enabled: boolean) => {
    setMessage(null);
    const result = await window.skeudenn.debug.setEnabled(enabled);
    if (result.status === 'ok') setState(result.state);
    else setMessage(result.message);
  };

  const openFolder = async () => {
    setMessage(null);
    const result = await window.skeudenn.debug.openLogsFolder();
    if (result.status === 'empty') setMessage(t('noLogs'));
    else if (result.status === 'error') setMessage(result.message);
  };

  return (
    <SettingsSection title={t('debugTitle')}>
      <SettingCheckbox
        label={t('debugMode')}
        hint={t('debugHint')}
        checked={state?.enabled ?? false}
        onChange={(enabled) => void change(enabled)}
      />
      {state?.forced && <p className="text-sm text-muted-foreground">{t('debugForced')}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" onClick={() => void openFolder()}>
          <FolderOpen />
          {t('openLogs')}
        </Button>
        {message && (
          <span role="status" className="text-sm">
            {message}
          </span>
        )}
      </div>
    </SettingsSection>
  );
}
