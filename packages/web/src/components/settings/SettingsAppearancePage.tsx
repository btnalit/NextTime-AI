import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { LangSwitch } from '../LangSwitch.js';
import { PageHeader } from '../kit/page-header.js';
import { SettingsRow, SettingsSection } from './settings-layout.js';

/**
 * components/settings/SettingsAppearancePage: 设置 · 外观 (`#/settings/appearance`, console redesign
 * batch 2) — the interface language, kept in this browser. The theme follows the system until the
 * manual switch lands after the settings page has settled (decision D6); nothing stands in for it
 * here until then.
 */
export function SettingsAppearancePage() {
  const t = useT();
  return (
    <div className="page settings-page">
      <PageHeader breadcrumb={breadcrumbFor('appearance', t)} title={t('外观', 'Appearance')} />
      <SettingsSection title={t('外观', 'Appearance')} testId="settings-appearance">
        <SettingsRow
          label={t('界面语言', 'Interface language')}
          description={t(
            '控制台显示中文还是英文，只存在这台浏览器里。',
            'Whether the console shows Chinese or English. Kept in this browser only.',
          )}
          control={<LangSwitch />}
        />
      </SettingsSection>
    </div>
  );
}
