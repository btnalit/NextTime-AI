import type { DecisionItem, DecisionKind } from '../../lib/decisions.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import type { StatTileDeco } from '../kit/data-panel.js';
import { Icon, type IconName } from '../kit/icon.js';

/** Each kind's mark: an icon in a decorative tile — a category, never good or bad (the data-panel
 *  board's rule for `--deco-*`). The words in the row say what it is. */
const KIND_MARK: Readonly<Record<DecisionKind, { icon: IconName; deco: StatTileDeco }>> = {
  action: { icon: 'approvals', deco: 'violet' },
  checkpoint: { icon: 'user', deco: 'violet' },
  connectionRequest: { icon: 'connections', deco: 'cyan' },
  adminProposals: { icon: 'inbox', deco: 'indigo' },
  goal: { icon: 'flag', deco: 'blue' },
};

export interface DecisionListProps {
  readonly items: readonly DecisionItem[];
  /** Names the list for assistive technology (「等你决定」). */
  readonly label: string;
  /** Runs when a row is opened — the bell closes its popover. */
  readonly onOpen?: () => void;
  readonly testId?: string;
}

/**
 * components/decisions/DecisionList: 「等你决定」 rows — what to decide, which kind of decision and
 * how long it has waited, oldest first (`lib/decisions`). The bell shows the first few; 今天
 * shows them all. A row the reader cannot open where it is decided stays as text.
 */
export function DecisionList({ items, label, onOpen, testId }: DecisionListProps) {
  const t = useT();
  return (
    <ul className="decision-list" aria-label={label} data-testid={testId}>
      {items.map((item) => {
        const mark = KIND_MARK[item.kind];
        const body = (
          <>
            <span className={`decision-mark dp-deco-${mark.deco}`} aria-hidden="true">
              <Icon name={mark.icon} size="s" />
            </span>
            <span className="decision-text">
              <span className="decision-title">{item.title}</span>
              <span className="decision-meta">
                {item.detail}
                {item.since !== null ? (
                  <>
                    <span aria-hidden="true"> · </span>
                    <time dateTime={item.since} title={formatDateTime(item.since)}>
                      {formatRelative(item.since, t)}
                    </time>
                  </>
                ) : null}
              </span>
            </span>
            {item.href !== null ? (
              <Icon name="chevron-right" size="s" className="decision-chevron" />
            ) : null}
          </>
        );
        return (
          <li
            key={item.key}
            className="decision-row"
            data-kind={item.kind}
            data-testid="decision-row"
          >
            {item.href !== null ? (
              <a href={item.href} className="decision-link" onClick={onOpen}>
                {body}
              </a>
            ) : (
              <span className="decision-link">{body}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
