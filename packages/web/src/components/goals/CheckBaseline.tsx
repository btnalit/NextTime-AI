import type {
  AcceptanceCheckIntent,
  GoalCheckBaselineWire,
  GoalDetailWire,
  GoalPlan,
} from '@nexttime/shared';
import { auditHref } from '../../lib/audit.js';
import {
  type IntentCheck,
  baselineReason,
  checkBaselineOf,
  checkIntentLabel,
  checkIntentMeaning,
  intentChecks,
} from '../../lib/check-baselines.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import { checkErrorReason, goalFirstAttemptAt, planCheckSentence } from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { CopyButton } from '../kit/copy-button.js';
import { RouteLink } from '../kit/route-link.js';

/** What a check the platform makes says of the time before the work. */
export function CheckIntentTag({ intent }: { readonly intent: AcceptanceCheckIntent }) {
  const t = useT();
  return (
    <span className="tag" data-testid="goal-check-intent" data-intent={intent}>
      {checkIntentLabel(intent, t)}
    </span>
  );
}

function reasonText(code: string, t: Translate): string {
  return baselineReason(code, t) ?? checkErrorReason(code, t);
}

/**
 * components/goals/CheckBaselineLine (RS2, docs/pre-work-baseline-design-2026-12-23.md §4): under a
 * check of the plan in force, how it stood before the goal's work — what the platform will look at,
 * what it saw, when, and what that rests on. A look that is not as the check expects says so; what
 * the requester can do about it is the page's note (`baselinePauseText`). A look that settled once a
 * step had started (`afterStepsStarted`: a revision changed the check, or the goal ran a while under
 * an earlier release) is never called "before the work".
 */
export function CheckBaselineLine({
  check,
  detail,
}: {
  readonly check: IntentCheck;
  readonly detail: GoalDetailWire;
}) {
  const t = useT();
  const intent = check.intent ?? 'change';
  const baseline = checkBaselineOf(detail, check.key);
  if (baseline === undefined) {
    const text = beforeLookText(detail, intent, t);
    return text === null ? null : (
      <span
        className="w-full text-small text-3"
        data-testid="goal-check-baseline"
        data-baseline="none"
      >
        {text}
      </span>
    );
  }
  const off = baseline.verdict === 'not_as_expected' || baseline.verdict === 'not_seen';
  return (
    <span
      className="w-full row-wrap text-small"
      data-testid="goal-check-baseline"
      data-baseline={baseline.status}
      data-verdict={baseline.verdict}
    >
      <span className={off ? 'text-warn' : 'text-3'}>{lookText(baseline, detail, t)}</span>
      <BaselineEvidence baseline={baseline} />
    </span>
  );
}

/** Before any look: what the platform will look for, while the goal can still get there. */
function beforeLookText(
  detail: GoalDetailWire,
  intent: AcceptanceCheckIntent,
  t: Translate,
): string | null {
  if (detail.status === 'proposed') {
    return t(`${checkIntentMeaning(intent, t)}。`, `It ${checkIntentMeaning(intent, t)}.`);
  }
  if (!detail.acceptance.baselinesRequired) return null;
  if (detail.status !== 'running' && detail.status !== 'paused') return null;
  return goalFirstAttemptAt(detail) === null
    ? t(
        '第一步开始前平台会先看一次它成不成立，还没看。',
        'Before the first step starts the platform looks once whether it holds; it has not looked yet.',
      )
    : t(
        '目标往下做之前平台会先看一次它成不成立，还没看。',
        'Before the goal goes on the platform looks once whether it holds; it has not looked yet.',
      );
}

function lookText(baseline: GoalCheckBaselineWire, detail: GoalDetailWire, t: Translate): string {
  const nth =
    baseline.look > 1 ? t(`（第 ${baseline.look} 次看）`, ` (look ${baseline.look})`) : '';
  if (baseline.status === 'pending') {
    const began = goalFirstAttemptAt(detail) !== null;
    const tried = baseline.lastError
      ? t(
          `上次没看成：${reasonText(baseline.lastError, t)}，稍后再试。`,
          ` The last try got no answer: ${reasonText(baseline.lastError, t)}; it tries again shortly.`,
        )
      : '';
    return `${t(
      `平台正在先看它成不成立${nth}，看完${began ? '目标才往下做' : '步骤才开始'}。`,
      `The platform is looking whether it holds first${nth}; ${began ? 'the goal goes on' : 'the steps start'} once it has seen.`,
    )}${tried}`;
  }
  if (baseline.status === 'superseded') {
    return detail.status === 'running' || detail.status === 'paused'
      ? t(
          '目标停下时平台还没看完它成不成立，继续之后会再看。',
          'The goal stopped before the platform finished looking whether it holds; it looks again once resumed.',
        )
      : t(
          '目标停下时平台还没看完它成不成立。',
          'The goal stopped before the platform finished looking whether it holds.',
        );
  }
  const after = baseline.afterStepsStarted === true;
  const when = after
    ? t(
        `步骤开始之后平台才看${nth}，不是开工前的样子：`,
        `The platform looked only once steps had started${nth}, so this is not how it was before the work: `,
      )
    : t(`开工前平台看过${nth}：`, `The platform looked before the work${nth}: `);
  const stopped = after
    ? t('所以目标没有往下做。', 'So the goal did not go on.')
    : t('所以目标一步都没有开始。', 'So the goal started no step.');
  if (baseline.status === 'unavailable') {
    const reason = baseline.lastError
      ? reasonText(baseline.lastError, t)
      : t('没有记下原因', 'no reason was recorded');
    return `${when}${t(`没看成，${reason}。`, `it could not tell, because ${reason}. `)}${stopped}`;
  }
  const holds = baseline.status === 'satisfied';
  const why =
    !holds && baseline.lastError
      ? t(`（${reasonText(baseline.lastError, t)}）`, ` (${reasonText(baseline.lastError, t)})`)
      : '';
  if (baseline.verdict === 'as_expected') {
    return `${when}${
      holds
        ? t('已经成立，和计划要求的一样。', 'it held, as the plan requires.')
        : t(
            `还不成立${why}，和计划说的一样。之后通过，说明是在目标运行期间变成这样的。`,
            `it did not hold yet${why}, as the plan says. If it passes later, that came about while the goal ran.`,
          )
    }`;
  }
  return `${when}${
    holds
      ? t(
          `已经成立${after ? '，可能是前面的步骤造成的' : ''}。计划期望由这个目标带来这个变化，再通过也说明不了什么。`,
          `it held already${after ? ', perhaps through an earlier step' : ''}. The plan expects this goal to bring it about, so its passing would show nothing. `,
        )
      : t(
          `不成立${why}。计划要求它一直保持。`,
          `it did not hold${why}. The plan requires it to stay so. `,
        )
  }${stopped}`;
}

/** Under a proposal's checks: what comes of what each says of the time before the work, said once.
 *  Nothing when the platform looks at none. */
export function ChecksLookedFirst({ detail }: { readonly detail: GoalDetailWire }) {
  const t = useT();
  if (detail.status !== 'proposed' || intentChecks(detail.planRevision.plan).length === 0) {
    return null;
  }
  return (
    <span className="text-small text-3" data-testid="goal-baselines-ahead">
      {t(
        '确认后、第一步开始前，平台先看一次它们成不成立；和这里写的不一样，目标就一步都不做，停下来等请求人决定。',
        'Once confirmed, before the first step starts, the platform looks once whether they hold; if one is not as said here, the goal starts nothing and pauses for its requester to decide.',
      )}
    </span>
  );
}

/** When a look settled and what it rests on: the Observation, or the Fact and when that was last
 *  confirmed — the graph may lag behind the world. */
function BaselineEvidence({ baseline }: { readonly baseline: GoalCheckBaselineWire }) {
  const t = useT();
  if (baseline.settledAt === null) return null;
  return (
    <span className="row-wrap text-3">
      <time title={formatDateTime(baseline.settledAt)}>
        {formatRelative(baseline.settledAt, t)}
      </time>
      {baseline.observationId ? (
        <span className="row-wrap">
          {t('观测', 'Observation')}
          <span className="mono">{shortId(baseline.observationId)}</span>
          <CopyButton
            value={baseline.observationId}
            label={t('复制观测 ID', 'Copy observation id')}
          />
        </span>
      ) : null}
      {baseline.factId ? (
        <RouteLink
          href={auditHref({ nodeId: baseline.factId })}
          whenRefused="hide"
          testId="goal-check-baseline-fact"
        >
          {t('查看依据的事实', 'View the evidence fact')}
        </RouteLink>
      ) : null}
      {baseline.factConfirmedAt ? (
        <span>
          {t('这条事实最后确认于', 'the fact was last confirmed')}{' '}
          <time title={formatDateTime(baseline.factConfirmedAt)}>
            {formatRelative(baseline.factConfirmedAt, t)}
          </time>
        </span>
      ) : null}
    </span>
  );
}

/** The goal's confirm card (RS2): the checks the platform looks at before the first step, each with
 *  how it should stand then — what the requester agrees the goal is to change, or to leave as it is.
 *  Nothing when the plan has none. */
export function IntentChecksBasis({
  plan,
  gateNames,
  objectNames,
}: {
  readonly plan: GoalPlan;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly objectNames?: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const checks = intentChecks(plan);
  if (checks.length === 0) return null;
  return (
    <div className="stack-s text-13 text-text" data-testid="goal-confirm-intent">
      <span>
        {t(
          '第一步开始前，平台先看一次下面的验收检查。和这里写的不一样，目标就一步都不做，停下来等你决定：',
          'Before the first step starts, the platform looks once at the acceptance checks below. If one is not as said here, the goal starts nothing and pauses for you to decide:',
        )}
      </span>
      <ul className="stack-s m-0 p-0 list-none">
        {checks.map((check) => {
          const intent = check.intent ?? 'change';
          return (
            <li key={check.key} className="stack-s" data-testid="goal-confirm-intent-check">
              <span className="row-wrap">
                <span className="mono">{check.key}</span>
                <CheckIntentTag intent={intent} />
                <span className="text-small text-3">{checkIntentMeaning(intent, t)}</span>
              </span>
              <span className="wrap-anywhere">
                {planCheckSentence(check, gateNames, t, objectNames)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
