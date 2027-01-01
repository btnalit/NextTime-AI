import type { ReactNode, Ref } from 'react';
import { decisionReasonText } from '../../lib/decision-reason.js';
import { actionKindLabel, actionKindRaw, formatDateTime, formatTime } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { Button } from '../kit/button.js';
import { Icon, type IconName } from '../kit/icon.js';

/** Who decided a request, when, and why, as its row says (`get_action`). */
export interface CardDecision {
  readonly decidedBy: string;
  /** `null` while it is read, and for an account the reader cannot see. */
  readonly name: string | null;
  readonly decidedAt: string | null;
  readonly reason: string | null;
}

const ICON: Readonly<Record<'allowed' | 'refused' | 'lapsed', IconName>> = {
  allowed: 'check',
  refused: 'close',
  lapsed: 'clock',
};

/** What was decided, whatever became of it since: a failed action was still approved. */
function decided(status: string): keyof typeof ICON {
  if (status === 'rejected' || status === 'denied') return 'refused';
  if (status === 'expired' || status === 'withdrawn') return 'lapsed';
  return 'allowed';
}

/**
 * components/approvals/DecidedLine (docs/console/design-gap-2026-12-23.md 9.6, page 3 F): what a
 * chat's approval card becomes once the request is decided — one line that says who decided what,
 * when and why, so the conversation goes on past it. 「查看」 opens the card as it was. A request
 * nobody decided by hand (auto-approved, denied, expired), or one the reader may not look up, says
 * only what it was and how it ended.
 */
export function DecidedLine({
  actionKindTag,
  scope,
  status,
  decision,
  outcome,
  open,
  onToggle,
  toggleRef,
}: {
  readonly actionKindTag: string;
  readonly scope: string | null;
  readonly status: string;
  readonly decision: CardDecision | null;
  /** The card's status chip. */
  readonly outcome: ReactNode;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly toggleRef?: Ref<HTMLButtonElement>;
}) {
  const t = useT();
  const what = `${actionKindLabel(actionKindTag)}${scope ? ` ${scope}` : ''}`;
  const name = decision?.name ?? null;
  const reason = decision?.reason
    ? decisionReasonText(decision.reason, t).text.replace(/\s+/g, ' ')
    : null;
  const answer = decided(status);
  return (
    <div className="decided-line" data-testid="action-card-decided">
      <Icon name={ICON[answer]} size="s" className={`decided-line-${answer}`} />
      <p className="decided-line-text" title={actionKindRaw(actionKindTag)}>
        {name !== null && answer !== 'lapsed' ? (
          <>
            <strong>{name}</strong>
            {answer === 'refused' ? t(' 拒绝了', ' rejected ') : t(' 批准了', ' approved ')}
          </>
        ) : null}
        {t(`「${what}」`, `“${what}”`)}
        {reason ? <span className="text-3">{t(`：${reason}`, `: ${reason}`)}</span> : null}
      </p>
      {decision?.decidedAt ? (
        <time className="text-3 text-small" title={formatDateTime(decision.decidedAt)}>
          {formatTime(decision.decidedAt)}
        </time>
      ) : null}
      {outcome}
      <Button
        ref={toggleRef}
        variant="ghost"
        size="s"
        aria-expanded={open}
        aria-label={
          open ? t(`收起「${what}」`, `Hide “${what}”`) : t(`查看「${what}」`, `View “${what}”`)
        }
        onClick={onToggle}
        data-testid="action-card-toggle"
      >
        {open ? t('收起', 'Hide') : t('查看', 'View')}
      </Button>
    </div>
  );
}
