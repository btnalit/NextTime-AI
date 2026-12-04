import { useT } from '../../lib/i18n.js';
import { breadcrumbFor } from '../../lib/nav.js';
import { LangSwitch } from '../LangSwitch.js';
import { PageHeader } from '../kit/page-header.js';
import { ThemePicker } from './ThemePicker.js';
import { SettingsRow, SettingsSection } from './settings-layout.js';

/**
 * components/settings/SettingsAppearancePage: 设置 · 外观 (`#/settings/appearance`, console redesign
 * batch 2) — the theme (decision D6, batch 6: follow the system, or pin light or dark) and the
 * interface language. Both are kept in this browser only.
 */
export function SettingsAppearancePage() {
  const t = useT();
  return (
    <div className="page settings-page">
      <PageHeader breadcrumb={breadcrumbFor('appearance', t)} title={t('外观', 'Appearance')} />
      {/* Legacy 1023 (#1665): the section says what it holds, not the page title again. */}
      <SettingsSection title={t('主题与语言', 'Theme and language')} testId="settings-appearance">
        <SettingsRow
          label={t('主题', 'Theme')}
          description={t(
            '跟随系统时，电脑切到深色，控制台也跟着变。只存在这台浏览器里。',
            'Match system follows your computer’s light or dark setting. Kept in this browser only.',
          )}
          testId="settings-theme"
        >
          <ThemePicker />
        </SettingsRow>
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
