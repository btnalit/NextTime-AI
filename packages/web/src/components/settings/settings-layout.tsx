import { type ReactNode, useId, useState } from 'react';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';

export interface SettingsSectionProps {
  readonly title: string;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly testId?: string;
}

/**
 * components/settings/settings-layout (console redesign batch 2, refactor plan §4.3): 设置's two
 * building blocks. A **section** is one titled surface on a group's page (个人资料, 我的工作区,
 * 会话凭证…); its **rows** say what one setting is on the left and hold its control on the right,
 * divided by a hairline — the settings board's layout. Below 640px a row's control drops under its
 * text (styles/pages.css `.settings-row`).
 */
export function SettingsSection({ title, description, children, testId }: SettingsSectionProps) {
  const titleId = useId();
  return (
    <section className="settings-section" aria-labelledby={titleId} data-testid={testId}>
      <header className="settings-section-head">
        <h2 id={titleId} className="settings-section-title">
          {title}
        </h2>
        {description !== undefined ? (
          <p className="settings-section-description">{description}</p>
        ) : null}
      </header>
      <div className="settings-section-body">{children}</div>
    </section>
  );
}

export interface SettingsRowProps {
  readonly label: ReactNode;
  readonly description?: ReactNode;
  /** What changes the setting, at the row's right: a button, a switch of segments, a value. */
  readonly control?: ReactNode;
  /** Under the row, full width — a form that opened from the row's button. */
  readonly children?: ReactNode;
  readonly testId?: string;
}

export function SettingsRow({ label, description, control, children, testId }: SettingsRowProps) {
  return (
    <div className="settings-row" data-testid={testId}>
      <div className="settings-row-main">
        <div className="settings-row-text">
          <span className="settings-row-label">{label}</span>
          {description !== undefined ? (
            <span className="settings-row-description">{description}</span>
          ) : null}
        </div>
        {control !== undefined ? <div className="settings-row-control">{control}</div> : null}
      </div>
      {children !== undefined && children !== null ? (
        <div className="settings-row-panel">{children}</div>
      ) : null}
    </div>
  );
}

export interface SettingsDisclosureRowProps {
  readonly label: string;
  readonly description?: ReactNode;
  /** The button's text while the form is closed (「修改密码」). */
  readonly openLabel: string;
  /** The form — rendered only while open, so a closed row keeps nothing typed. */
  readonly children: ReactNode;
  readonly testId?: string;
}

/** A row whose button opens a form under it — for a setting changed rarely (the password, binding
 *  a key), so the page stays a list of what is set rather than a wall of empty fields. 「收起」
 *  closes it again and drops what was typed. */
export function SettingsDisclosureRow({
  label,
  description,
  openLabel,
  children,
  testId,
}: SettingsDisclosureRowProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  return (
    <SettingsRow
      label={label}
      description={description}
      testId={testId}
      control={
        <Button
          variant="secondary"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? t('收起', 'Close') : openLabel}
        </Button>
      }
    >
      {open ? <div id={panelId}>{children}</div> : null}
    </SettingsRow>
  );
}
