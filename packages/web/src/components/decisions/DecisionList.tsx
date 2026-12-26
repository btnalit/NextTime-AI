import { type DecisionItem, type DecisionKind, waitedText } from '../../lib/decisions.js';
import { formatDateTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { type Tone, statusChipStyle } from '../../lib/status-tone.js';
import type { StatTileDeco } from '../kit/data-panel.js';
import { Icon, type IconName } from '../kit/icon.js';

/** Each kind's mark: an icon in a tinted tile. An action's takes its impact's tone instead, the
 *  one 审批中心 gives it. The words in the row say both, so colour never carries either alone. */
const KIND_MARK: Readonly<Record<DecisionKind, { icon: IconName; deco: StatTileDeco | Tone }>> = {
  action: { icon: 'approvals', deco: 'neutral' },
  checkpoint: { icon: 'user', deco: 'warn' },
  connectionRequest: { icon: 'connections', deco: 'info' },
  adminProposals: { icon: 'inbox', deco: 'info' },
  goal: { icon: 'flag', deco: 'warn' },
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
 * folds what is past its first five. A row the reader cannot open where it is decided stays as text.
 */
export function DecisionList({ items, label, onOpen, testId }: DecisionListProps) {
  const t = useT();
  return (
    <ul className="decision-list decision-list-waiting" aria-label={label} data-testid={testId}>
      {items.map((item) => {
        const mark = KIND_MARK[item.kind];
        const deco =
          item.impact !== undefined ? statusChipStyle('blastRadius', item.impact).tone : mark.deco;
        const body = (
          <>
            <span className={`decision-mark dp-deco-${deco}`} aria-hidden="true">
              <Icon name={mark.icon} size="s" />
            </span>
            <span className="decision-text decision-text-waiting">
              <span className="decision-title">{item.title}</span>
              <span className="decision-meta">{item.detail}</span>
              {item.since !== null ? (
                <time
                  className="decision-wait"
                  dateTime={item.since}
                  title={formatDateTime(item.since)}
                  data-volatile
                >
                  {waitedText(item.since, t)}
                </time>
              ) : null}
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
