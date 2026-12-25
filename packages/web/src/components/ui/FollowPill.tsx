import { useT } from '../../lib/i18n.js';
import { Icon } from './Icon.js';

export interface FollowPillProps {
  /** Messages that arrived below the fold since the reader scrolled up. */
  readonly count: number;
  readonly onClick: () => void;
  readonly testId?: string;
}

/**
 * components/ui/FollowPill (S6-A0, §5.9 — the visible half of the W3 fix): the small floating
 * 「回到最新」 a chat shows while the reader has scrolled away from the live end, with how many
 * messages came since. Clicking goes there and follows the output again.
 */
export function FollowPill({ count, onClick, testId }: FollowPillProps) {
  const t = useT();
  const shown = count > 99 ? '99+' : String(count);
  const label =
    count > 0
      ? t(
          `回到最新 · ${shown} 条新消息`,
          `Back to latest · ${shown} new message${count === 1 ? '' : 's'}`,
        )
      : t('回到最新', 'Back to latest');
  return (
    <button
      type="button"
      className="follow-pill"
      onClick={onClick}
      data-testid={testId}
      data-count={count}
    >
      <Icon name="arrow-down" size="s" />
      <span className="follow-pill-label">{label}</span>
    </button>
  );
}
