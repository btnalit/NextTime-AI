import {
  type PreviousStepApprovalWire,
  type StepApprovalDetailWire,
  type StepApprovalWire,
  visibleLines,
} from '@nexttime/shared';
import { prettyJsonVisible, redactSensitive } from '../../lib/format.js';
import { useT } from '../../lib/i18n.js';
import { hrefs } from '../../lib/router.js';
import {
  approverPhrase,
  expiryText,
  outcomeSentence,
  personName,
  promptAuthorText,
} from '../../lib/step-approvals.js';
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
                  <pre className="code-block">{prettyJsonVisible(cut)}</pre>
                </>
              )}
            </div>
          </details>
        );
      })}
    </div>
  );
}

/** The start of an output too long for the card (`StepApprovalUpstreamWireSchema`), or `null`. */
function cutShortOf(output: Record<string, unknown> | null): string | null {
  return output?.cutShort === true && typeof output.json === 'string' ? output.json : null;
}
