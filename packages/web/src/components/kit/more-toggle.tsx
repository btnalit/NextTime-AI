import { useT } from '../../lib/i18n.js';
import { Button } from './button.js';
import { Icon } from './icon.js';

/** The last line of a card whose list is folded to its first few: how many more there are, and
 *  back. One button for both, so focus stays on it. */
export function MoreToggle({
  expanded,
  onChange,
  more,
  testId,
}: {
  readonly expanded: boolean;
  readonly onChange: (expanded: boolean) => void;
  /** What the fold says: 「还有 3 件」. */
  readonly more: string;
  readonly testId: string;
}) {
  const t = useT();
  return (
    <div className="more-toggle">
      <Button
        variant="ghost"
        size="s"
        onClick={() => onChange(!expanded)}
        aria-expanded={expanded}
        data-testid={testId}
      >
        {expanded ? t('收起', 'Show fewer') : more}
        <Icon name="chevron-down" size="s" />
      </Button>
    </div>
  );
}
