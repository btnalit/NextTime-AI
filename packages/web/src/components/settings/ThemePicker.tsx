import { useT } from '../../lib/i18n.js';
import { THEME_PREFERENCES, type ThemePreference, useThemePreference } from '../../lib/theme.js';
import { Icon } from '../kit/icon.js';

/**
 * components/settings/ThemePicker (decision D6, console batch 6): 设置 · 外观's theme choice — three
 * radio cards, each showing a small console drawn in that theme. The previews are not pictures:
 * each pane carries its own `data-theme`, so `styles/tokens.css` paints it with the same tokens the
 * console uses (跟随系统 shows a light and a dark half). Native radios, visually hidden, keep the
 * arrow-key and screen-reader behaviour of a radio group; the card shows their focus ring.
 */
export function ThemePicker() {
  const t = useT();
  const [preference, setPreference] = useThemePreference();
  const label: Record<ThemePreference, string> = {
    system: t('跟随系统', 'Match system'),
    light: t('浅色', 'Light'),
    dark: t('深色', 'Dark'),
  };
  return (
    <div className="theme-picker" role="radiogroup" aria-label={t('主题', 'Theme')}>
      {THEME_PREFERENCES.map((option) => {
        const checked = option === preference;
        return (
          <label
            key={option}
            className="theme-option"
            data-checked={checked || undefined}
            data-testid={`theme-option-${option}`}
          >
            <input
              type="radio"
              name="console-theme"
              value={option}
              checked={checked}
              onChange={() => setPreference(option)}
              className="visually-hidden"
            />
            <span className="theme-preview" aria-hidden="true">
              {option === 'system' ? (
                <>
                  <ThemePane theme="light" />
                  <ThemePane theme="dark" />
                </>
              ) : (
                <ThemePane theme={option} />
              )}
            </span>
            <span className="theme-option-label">
              {label[option]}
              {checked ? <Icon name="check" /> : null}
            </span>
          </label>
        );
      })}
    </div>
  );
}

/** A console in miniature: the sidebar with its selected pill, a title, two lines, a card with a
 *  primary button — enough to tell the themes apart at a glance. */
function ThemePane({ theme }: { readonly theme: 'light' | 'dark' }) {
  return (
    <span className="theme-pane" data-theme={theme}>
      <span className="theme-pane-rail">
        <span className="theme-pane-pill" />
        <span className="theme-pane-line" />
        <span className="theme-pane-line" />
      </span>
      <span className="theme-pane-body">
        <span className="theme-pane-line theme-pane-line-title" />
        <span className="theme-pane-line" />
        <span className="theme-pane-card">
          <span className="theme-pane-line" />
          <span className="theme-pane-button" />
        </span>
      </span>
    </span>
  );
}
