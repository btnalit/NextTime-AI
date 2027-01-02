import {
  type PreviousStepApprovalWire,
  type StepApprovalActionWire,
  type StepApprovalDetailWire,
  type StepApprovalWire,
  visibleLines,
  visibleText,
} from '@nexttime/shared';
import { redactSensitive, shortId } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import {
  approverPhrase,
  expiryText,
  followingBindingText,
  outcomeSentence,
  personName,
  promptAuthorText,
} from '../../lib/step-approvals.js';
import { ApprovalParams } from '../approvals/ApprovalParams.js';
import { KeyValue, type KeyValueItem } from '../kit/key-value.js';
import { OutputReader } from '../kit/markdown-reader.js';
import { RedactedNote } from '../kit/redacted-note.js';
import { RouteLink } from '../kit/route-link.js';
import { StatusChip } from '../kit/status-chip.js';

/** The question, as its writer wrote it: text of an agent's or a person's, never formatted. */
export function CheckpointQuestion({ approval }: { readonly approval: StepApprovalWire }) {
  const t = useT();
  return (
    <div className="stack-s">
      <span className="row-wrap">
        <StatusChip
          machine="stepApproval"
          status={approval.status}
          size="s"
          testId="checkpoint-status"
        />
        <span className="text-small text-3">{promptAuthorText(approval.promptAuthor, t)}</span>
      </span>
      <strong className="pre-wrap wrap-anywhere" data-testid="checkpoint-prompt">
        {visibleLines(approval.prompt)}
      </strong>
      <RedactedNote value={approval.prompt} />
    </div>
  );
}

/** What came of it: who answered and when, and the reason of a no. Nothing while it waits. */
export function CheckpointOutcome({
  outcome,
  readerId,
  testId = 'checkpoint-outcome',
}: {
  readonly outcome: PreviousStepApprovalWire;
  readonly readerId: string | null;
  readonly testId?: string;
}) {
  const t = useT();
  const sentence = outcomeSentence(outcome, readerId, t);
  if (sentence === null) return null;
  return (
    <div className="stack-s" data-testid={testId}>
      <span>{sentence}</span>
      {outcome.rejectReason !== null ? (
        <>
          <span className="pre-wrap wrap-anywhere" data-testid={`${testId}-reason`}>
            {t('理由：', 'Reason: ')}
            {visibleLines(outcome.rejectReason)}
          </span>
          <RedactedNote value={outcome.rejectReason} />
        </>
      ) : null}
    </div>
  );
}

/** Whose goal it is, who decides and until when, and what came of asking before. */
export function CheckpointFacts({
  card,
  readerId,
  onGoalPage,
}: {
  readonly card: StepApprovalDetailWire;
  readonly readerId: string | null;
  readonly onGoalPage: boolean;
}) {
  const t = useT();
  const waits = card.status === 'pending';
  const statement = `${visibleLines(card.statement)}${card.statementTruncated ? '…' : ''}`;
  const items: KeyValueItem[] = [
    ...(onGoalPage
      ? []
      : [
          {
            key: 'goal',
            label: t('目标', 'Goal'),
            value:
              card.goalRunId === null ? (
                <span className="wrap-anywhere">{statement}</span>
              ) : (
                <RouteLink
                  href={hrefs.goal(card.goalRunId)}
                  className="link-inline wrap-anywhere"
                  testId="checkpoint-goal-link"
                >
                  {statement}
                </RouteLink>
              ),
          },
          {
            key: 'requester',
            label: t('请求人', 'Requested by'),
            value:
              card.requester.id === readerId
                ? t(`${personName(card.requester)}（你）`, `${personName(card.requester)} (you)`)
                : personName(card.requester),
          },
        ]),
    {
      key: 'step',
      label: t('计划里的步骤', 'Step of the plan'),
      value: <span className="mono wrap-anywhere">{card.stepKey}</span>,
    },
    {
      key: 'approver',
      label: t('由谁决定', 'Who decides'),
      value: (
        <>
          {approverPhrase(card, readerId, t)}
          {card.approver.kind === 'gate' && card.deciderCount !== null ? (
            <span className="text-3">
              {t(`，现在有 ${card.deciderCount} 人`, ` (${card.deciderCount} now)`)}
            </span>
          ) : null}
        </>
      ),
    },
    ...(waits
      ? [
          {
            key: 'expires',
            label: t('最晚', 'Decide by'),
            value: (
              <>
                {expiryText(card.expiresAt, t)}
                <span className="text-3">{t('，过期不算同意', '; running out is not a yes')}</span>
              </>
            ),
          },
        ]
      : []),
    ...(card.previous !== null
      ? [
          {
            key: 'previous',
            label: t('上一次的结果', 'Last time'),
            value: (
              <CheckpointOutcome
                outcome={card.previous}
                readerId={readerId}
                testId="checkpoint-previous"
              />
            ),
          },
        ]
      : []),
  ];
  return <KeyValue testId="checkpoint-facts" items={items} />;
}

/** What the steps before it reported — or, for one who may not read the goal, that they are not
 *  shown it and whom to ask. */
export function CheckpointUpstream({ card }: { readonly card: StepApprovalDetailWire }) {
  const t = useT();
  if (card.upstream === null) {
    return (
      <span className="text-small text-3" data-testid="checkpoint-upstream-hidden">
        {t(
          `你看不到前面步骤的结果。问题里没写清楚的，先问请求人 ${personName(card.requester)}。`,
          `You are not shown what the steps before it found. If the question does not say enough, ask the requester, ${personName(card.requester)}, first.`,
        )}
      </span>
    );
  }
  if (card.upstream.length === 0) return null;
  // One result is what the question is about: it is read before answering, not after a click.
  const only = card.upstream.length === 1;
  return (
    <div className="stack-s" data-testid="checkpoint-upstream">
      {card.upstream.map(({ stepKey, output }) => {
        const cut = cutShortOf(output);
        return output === null ? (
          <span key={stepKey} className="text-small text-3 wrap-anywhere">
            {t(`步骤 ${stepKey} 没有交回结果`, `Step ${stepKey} handed back no result`)}
          </span>
        ) : (
          <details key={stepKey} className="disclosure" open={only}>
            <summary>{t(`步骤 ${stepKey} 交回的结果`, `What step ${stepKey} handed back`)}</summary>
            <div className="disclosure-body stack-s">
              {cut === null ? (
                <OutputReader
                  value={redactSensitive(output)}
                  fileName={stepKey}
                  redactedTestId="checkpoint-upstream-redacted"
                />
              ) : (
                <>
                  <span className="text-small text-3">
                    {t(
                      '太长，这里只有开头；完整的在目标页的这一步里。',
                      'Too long to show whole: this is the start. The goal’s page has all of it, on that step.',
                    )}
                  </span>
                  <CutText
                    text={cut}
                    label={t(
                      `步骤 ${stepKey} 交回的结果的开头`,
                      `The start of what ${stepKey} handed back`,
                    )}
                  />
                </>
              )}
            </div>
          </details>
        );
      })}
    </div>
  );
}

/** The start of what is too long to show whole, in a box that scrolls: named, and the keyboard
 *  reaches it (UX on #2066). */
function CutText({ text, label }: { readonly text: string; readonly label: string }) {
  return (
    <section
      className="code-block pre-wrap checkpoint-cut"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to take the focus to be scrolled by keyboard
      tabIndex={0}
      aria-label={label}
    >
      {visibleLines(text)}
    </section>
  );
}

/** The start of an output too long for the card (`StepApprovalUpstreamWireSchema`), or `null`. */
function cutShortOf(output: Record<string, unknown> | null): string | null {
  return output?.cutShort === true && typeof output.json === 'string' ? output.json : null;
}

/** GO19b (design §8.4): the actions the answer lets happen — which gate does what, with which
 *  parameters as far as they are known, whether other steps come first, and whether somebody is asked
 *  about it again. Nothing where there is none, or once it is answered. */
export function CheckpointFollowing({ card }: { readonly card: StepApprovalDetailWire }) {
  const t = useT();
  const { following } = card;
  if (following === null || (following.actions.length === 0 && following.elsewhere === 0)) {
    return null;
  }
  return (
    <section
      className="stack-s"
      aria-label={t('同意之后的动作', 'Actions after a yes')}
      data-testid="checkpoint-following"
    >
      <span className="section-title">{t('同意之后的动作', 'Actions after a yes')}</span>
      {following.actions.length > 0 ? (
        <ul className="stack-s goal-steps">
          {following.actions.map((action) => (
            <FollowingAction
              key={action.stepKey}
              action={action}
              opensGoal={card.goalRunId !== null}
            />
          ))}
        </ul>
      ) : null}
      {following.elsewhere > 0 ? (
        <span className="text-small text-3" data-testid="checkpoint-following-elsewhere">
          {t(
            `后面${following.actions.length > 0 ? '还' : ''}有 ${following.elsewhere} 个动作在你不能审批的门上，这里不写是什么，执行前还问不问人也不写；要了解，先问请求人 ${personName(card.requester)}。`,
            `${following.elsewhere} ${following.actions.length > 0 ? 'more ' : ''}${following.elsewhere === 1 ? 'action comes' : 'actions come'} after it on gates whose actions you may not approve. What ${following.elsewhere === 1 ? 'it is' : 'they are'}, and whether anybody is asked before ${following.elsewhere === 1 ? 'it runs' : 'they run'}, is not said here; ask the requester, ${personName(card.requester)}, first.`,
          )}
        </span>
      ) : null}
    </section>
  );
}

/** Whether somebody is asked about an action once the plan gets to it. */
const FOLLOWING_ASKS: Readonly<
  Record<NonNullable<StepApprovalActionWire['asks']>, readonly [string, string, 'info' | 'warn']>
> = {
  approval: ['执行前还要单独审批', 'Approved on its own first', 'info'],
  nobody: ['直接执行，不再问人', 'Runs without asking', 'warn'],
  would_not_start: ['现在不会开始', 'Would not start now', 'warn'],
};

function FollowingAction({
  action,
  opensGoal,
}: {
  readonly action: StepApprovalActionWire;
  /** The reader can open the goal, which has the plan whole. */
  readonly opensGoal: boolean;
}) {
  const t = useT();
  const asks = action.asks === null ? null : FOLLOWING_ASKS[action.asks];
  const hasParams = Object.keys(action.params).length > 0;
  const bare = !hasParams && action.paramsCutShort === null && action.bindings.length === 0;
  return (
    <li
      className="goal-step stack-s"
      data-testid="checkpoint-following-action"
      data-step-key={action.stepKey}
      data-asks={action.asks ?? 'none'}
    >
      <div className="row-wrap" style={{ justifyContent: 'space-between' }}>
        <strong className="mono wrap-anywhere">{visibleText(action.operationName)}</strong>
        {asks === null ? null : (
          <span className={`chip chip-${asks[2]} chip-s`}>{t(asks[0], asks[1])}</span>
        )}
      </div>
      <span className="text-small text-3 wrap-anywhere">
        {t(
          `门「${action.gatekeeperName ?? shortId(action.gatekeeperId)}」 · 步骤 ${action.stepKey}`,
          `Gate “${action.gatekeeperName ?? shortId(action.gatekeeperId)}” · step ${action.stepKey}`,
        )}
        {action.afterOthers ? t(' · 前面还有别的步骤', ' · other steps come first') : ''}
        {bare ? t(' · 不带参数', ' · no parameters') : ''}
      </span>
      {hasParams ? (
        <>
          <ApprovalParams params={action.params} />
          <RedactedNote value={redactSensitive(action.params)} />
        </>
      ) : null}
      {action.paramsCutShort === null ? null : (
        <div className="stack-s" data-testid="checkpoint-following-params-cut">
          <span className="text-small text-warn">
            {opensGoal
              ? t(
                  '参数太长，这里只有开头；完整的在目标页的这一步里。',
                  'The parameters are too long to show whole: this is the start. The goal’s page has all of them, on that step.',
                )
              : t(
                  '参数太长，这里只有开头；其余的先问请求人。',
                  'The parameters are too long to show whole: this is the start. Ask the requester for the rest.',
                )}
          </span>
          <CutText
            text={action.paramsCutShort}
            label={t(
              `步骤 ${action.stepKey} 的参数的开头`,
              `The start of the parameters of ${action.stepKey}`,
            )}
          />
        </div>
      )}
      {action.bindings.length > 0 ? (
        <ul className="stack-s wrap-anywhere text-small">
          {action.bindings.map((binding) => (
            <li
              key={binding.to}
              className={binding.value === 'known' ? 'text-3' : 'text-warn'}
              data-testid="checkpoint-following-binding"
              data-value={binding.value}
            >
              {followingBindingText(binding, t)}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}
