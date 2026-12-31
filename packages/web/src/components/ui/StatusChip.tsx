import { useT } from '../../lib/i18n.js';
import { type StatusMachine, labelText, statusChipStyle } from '../../lib/status-tone.js';
import { InfoLabel } from '../kit/info-tip.js';

export interface StatusChipProps {
  readonly machine: StatusMachine;
  /** The wire value (`ActionRequest.status`, `Task.status`, ...). */
  readonly status: string;
  readonly size?: 's' | 'm';
  readonly className?: string;
  /** `data-testid` for the chip element (S6-A0 / C17: the platform pages' tests key on it). */
  readonly testId?: string;
  /** Said in place of the status's own word where the page knows more: 「停用 9 天」. */
  readonly text?: string;
  /** Why it stands so: the chip then opens to say it (`InfoLabel`; not inside another control). */
  readonly tip?: string | null;
}

/**
 * components/ui/StatusChip: renders a machine's status with the tone `lib/status-tone.ts` assigns
 * to it. Carries `data-status` (the raw wire value) so tests and e2e can assert on the exact
 * kernel state, and `data-tone` for the visual. An unknown value renders dashed with the raw
 * string — visible, never mis-styled. Every chip shows its label text; the colour is never the
 * only carrier of meaning (§5.9 principle 2).
 */
export function StatusChip({
  machine,
  status,
  size = 'm',
  className,
  testId,
  text: said,
  tip,
}: StatusChipProps) {
  const t = useT();
  const style = statusChipStyle(machine, status);
  const text = said ?? labelText(style, t);
  const classes = [
    'chip',
    `chip-${style.tone}`,
    size === 's' ? 'chip-s' : '',
    style.live ? 'chip-live' : '',
    style.unknown ? 'chip-unknown' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  if (tip) {
    return (
      <InfoLabel
        className={classes}
        testId={testId}
        data={{ 'data-status': status, 'data-tone': style.tone }}
        tip={tip}
      >
        {text}
      </InfoLabel>
    );
  }
  return (
    <span
      className={classes}
      data-status={status}
      data-tone={style.tone}
      data-testid={testId}
      title={style.unknown ? `Unknown ${machine} status: ${status}` : status}
    >
      {text}
    </span>
  );
}
