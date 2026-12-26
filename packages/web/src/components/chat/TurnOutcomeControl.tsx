import type { ObjectiveOutcome, TurnAttributionWire } from '@nexttime/shared';
import { useEffect, useRef, useState } from 'react';
import { usePermissions } from '../../hooks/usePermissions.js';
import { useRoleCan } from '../../hooks/useRoleCan.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { errorToastText, isForbiddenError } from '../../lib/errors.js';
import { formatDateTime, formatRelative } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { Confirm } from '../kit/confirm.js';
import { Icon } from '../kit/icon.js';
import { InfoLabel } from '../kit/info-tip.js';

export interface TurnOutcomeControlProps {
  readonly http: CapabilityCaller;
  readonly turn: TurnAttributionWire;
  /** The viewer's own principal id (`useWorkspaceIdentity`) — only the Turn's requester may judge
   *  it (`mark_turn_outcome` refuses anyone else with a 403), so nobody else sees the buttons. */
  readonly viewerId: string | null;
  readonly onChanged: (turn: TurnAttributionWire) => void;
  readonly onError: (title: string, description: string) => void;
}

const ICON = { achieved: 'thumb-up', not_achieved: 'thumb-down' } as const;

const OTHER: Record<ObjectiveOutcome, ObjectiveOutcome> = {
  achieved: 'not_achieved',
  not_achieved: 'achieved',
};

/**
 * components/chat/TurnOutcomeControl (S10 E1 结果归因, docs/s10-evolution-plan-2026-10-04.md
 * §3.1): the requester's own objective outcome, at the end of the row of actions under a finished
 * Turn's reply (batch 13b) — two buttons while there is none; once given, what was said and one
 * correction (a `medium` confirm — the second answer is final), then "已更正（原为…）".
 *
 * Renders nothing for a Turn with neither an outcome nor a viewer who may give one, and does not
 * ask about a Turn that was stopped.
 */
export function TurnOutcomeControl({
  http,
  turn,
  viewerId,
  onChanged,
  onError,
}: TurnOutcomeControlProps) {
  const t = useT();
  const permissions = usePermissions();
  const can = useRoleCan(http);
  const [busy, setBusy] = useState<ObjectiveOutcome | null>(null);
  const [correcting, setCorrecting] = useState(false);
  const isRequester =
    viewerId !== null && turn.startedBy === viewerId && can('mark_turn_outcome') !== false;
  const outcome = turn.outcome;
  const row = useRef<HTMLDivElement>(null);
  const answered = useRef(false);

  // The button that was pressed is gone once the answer is in: the keyboard goes on from what
  // stands there now, unless it is somewhere else already.
  useEffect(() => {
    if (outcome === null || !answered.current) return;
    answered.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !row.current?.contains(active)) return;
    row.current?.querySelector<HTMLElement>('button, [tabindex]')?.focus();
  }, [outcome]);

  if (turn.status === 'running') return null;
  if (outcome === null && (!isRequester || turn.status === 'interrupted')) return null;

  async function mark(next: ObjectiveOutcome): Promise<void> {
    const updated = (await http.call('mark_turn_outcome', {
      turnId: turn.id,
      outcome: next,
    })) as TurnAttributionWire;
    answered.current = true;
    onChanged(updated);
  }

  async function markFromButton(next: ObjectiveOutcome): Promise<void> {
    setBusy(next);
    try {
      await mark(next);
    } catch (err) {
      if (isForbiddenError(err)) permissions.markDenied('mark_turn_outcome');
      onError(t('无法记录目标结果', 'Could not record the outcome'), errorToastText(err, t));
    } finally {
      setBusy(null);
    }
  }

  const outcomeLabel = (value: ObjectiveOutcome) =>
    value === 'achieved' ? t('解决了', 'Solved') : t('没解决', 'Not solved');

  return (
    <div
      ref={row}
      className="turn-outcome"
      data-testid="turn-outcome"
      data-turn-id={turn.id}
      data-outcome={outcome?.outcome ?? 'unknown'}
    >
      {outcome === null ? (
        isRequester ? (
          <>
            <span className="turn-outcome-word">
              {t('这一轮解决问题了吗？', 'Did this turn solve it?')}
            </span>
            {(['achieved', 'not_achieved'] as const).map((value) => (
              <button
                type="button"
                className="text-action"
                key={value}
                disabled={busy !== null}
                aria-busy={busy === value}
                onClick={() => void markFromButton(value)}
                data-testid={`turn-outcome-${value}`}
              >
                <Icon name={ICON[value]} size="s" />
                <span className="turn-outcome-word">{outcomeLabel(value)}</span>
              </button>
            ))}
          </>
        ) : null
      ) : (
        <>
          <span
            title={`${formatDateTime(outcome.givenAt)} · ${formatRelative(outcome.givenAt, t)}`}
            data-testid="turn-outcome-given"
            tabIndex={outcome.revision === 1 ? undefined : -1}
          >
            {outcome.givenBy === viewerId
              ? t('你标了：', 'You said: ')
              : t('请求人标了：', 'The requester said: ')}
            <span className="turn-outcome-value" data-status={outcome.outcome}>
              {outcomeLabel(outcome.outcome)}
            </span>
            {outcome.revision === 2 && outcome.previousOutcome !== null
              ? t(
                  `（已更正，原为${outcomeLabel(outcome.previousOutcome)}）`,
                  ` (corrected from ${outcomeLabel(outcome.previousOutcome)})`,
                )
              : null}
          </span>
          {isRequester && outcome.revision === 1 ? (
            <Confirm
              tier="medium"
              open={correcting}
              onOpenChange={setCorrecting}
              anchor={
                <button
                  type="button"
                  className="text-action"
                  onClick={() => setCorrecting(true)}
                  data-testid="turn-outcome-correct"
                >
                  {t('更正', 'Correct')}
                </button>
              }
              title={t(
                `更正为“${outcomeLabel(OTHER[outcome.outcome])}”`,
                `Correct to “${outcomeLabel(OTHER[outcome.outcome])}”`,
              )}
              description={t(
                '每一轮只能更正一次，更正后不能再改。原来的判断会保留在记录里。',
                'A turn can be corrected once; after that the answer is final. The original answer stays on record.',
              )}
              confirmLabel={t('更正', 'Correct')}
              onConfirm={async () => {
                try {
                  await mark(OTHER[outcome.outcome]);
                } catch (err) {
                  if (isForbiddenError(err)) permissions.markDenied('mark_turn_outcome');
                  throw err;
                }
              }}
              testId="turn-outcome-correct-confirm"
            />
          ) : null}
        </>
      )}
    </div>
  );
}

/** The Procedure the entry agent *said* it followed, labelled as its own claim (not something the
 *  kernel observed — `ProcedureClaimWire.basis`), over the row of actions. */
export function TurnProcedure({ turn }: { readonly turn: TurnAttributionWire }) {
  const t = useT();
  if (turn.procedure === null) return null;
  return (
    <span className="turn-outcome-procedure" data-testid="turn-outcome-procedure">
      <span>{t('按流程', 'Procedure')}</span>
      <span className="turn-outcome-name">
        {turn.procedure.name} v{turn.procedure.version}
      </span>
      <InfoLabel
        className="turn-outcome-basis"
        tip={t(
          '入口 agent 自己报告的，内核没有核验它是否真的照做',
          'Reported by the entry agent itself; the kernel did not verify it was followed',
        )}
      >
        {t('agent 自报', 'agent-reported')}
      </InfoLabel>
    </span>
  );
}
