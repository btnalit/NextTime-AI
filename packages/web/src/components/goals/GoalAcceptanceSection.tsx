import type {
  AcceptanceCheck,
  GoalAcceptanceCheckWire,
  GoalAcceptanceRoundWire,
  GoalDetailWire,
} from '@nexttime/shared';
import { type RefObject, useEffect, useRef } from 'react';
import { auditHref } from '../../lib/audit.js';
import { baselinesUnrecorded, checkIntent, isIntentCheck } from '../../lib/check-baselines.js';
import type { CapabilityCaller } from '../../lib/clients.js';
import { formatDateTime, formatRelative, shortId } from '../../lib/format.js';
import {
  absenceBaselineOf,
  absenceOperationKey,
  checkErrorLabel,
  checkKindLabel,
  confirmCheckOrigin,
  goalEndsReported,
  goalFirstAttemptAt,
  goalHintStage,
  goalPlanSource,
  isStepAuthorityHint,
  isStepContractHint,
  planCheckSentence,
  planHintLines,
  reviewSubjectsSentence,
  roundCheckSentence,
} from '../../lib/goals.js';
import { type Translate, useT } from '../../lib/i18n.js';
import { infoTip } from '../../lib/info-tips.js';
import { deriveGoalCheckStatus } from '../../lib/status-tone.js';
import { CopyButton } from '../kit/copy-button.js';
import { Notice } from '../kit/notice.js';
import { RouteLink } from '../kit/route-link.js';
import { DashboardCard } from '../kit/section.js';
import { StatusChip } from '../kit/status-chip.js';
import { AbsenceBaselineLine, AbsenceBasis } from './AbsenceBasis.js';
import { CheckBaselineLine, CheckIntentTag, ChecksLookedFirst } from './CheckBaseline.js';
import { ReviewDeclaration, ReviewOutcome } from './ReviewCheck.js';
import type { AbsenceOperations } from './useAbsenceOperations.js';

export interface GoalAcceptanceSectionProps {
  readonly detail: GoalDetailWire;
  readonly gateNames: ReadonlyMap<string, string>;
  /** Legacy 470: the Objects the checks name by id, 「名字 · 类型」 (`useObjectLabels`). */
  readonly objectNames?: ReadonlyMap<string, string>;
  /** S11 「门确认不存在」 B: what each absence check rests on (`useAbsenceOperations`); with
   *  `http`, said under the check. */
  readonly absenceOperations?: AbsenceOperations;
  readonly http?: CapabilityCaller;
  /** Console batch 11d: the round and check a link came for (`hrefs.goalAcceptance`). It is
   *  scrolled to, focused and marked once; a round or check that is not there falls back to the
   *  card itself. */
  readonly target?: AcceptanceTarget | null;
}

export interface AcceptanceTarget {
  readonly round: number | null;
  readonly checkKey: string | null;
}

/** The check of `rounds` (the newest first) a link names: in the round it names, or in the newest
 *  one that has it. */
function aimedCheck(
  rounds: readonly GoalAcceptanceRoundWire[],
  target: AcceptanceTarget | null,
): { readonly round: number; readonly checkKey: string } | null {
  if (target === null || target.checkKey === null) return null;
  const { checkKey } = target;
  const round = rounds.find(
    (item) =>
      (target.round === null || item.round === target.round) &&
      item.checks.some((check) => check.checkKey === checkKey),
  );
  return round === undefined ? null : { round: round.round, checkKey };
}

/**
 * components/goals/GoalAcceptanceSection (S11 GO6): how the goal is verified (plan §4.6) — the
 * plan's acceptance checks read as sentences, what the person confirming was told about them
 * (hints), every verification round with each check's status and evidence (a Fact or a Decision
 * opens its provenance; an Observation shows its id), and — when the requester declared the goal
 * achieved over checks that had not passed — those checks. Under an absence check of the plan, what
 * its "not there" rests on (`AbsenceBasis`) and the platform's look before the goal's work
 * (`AbsenceBaselineLine`, S11 「门确认不存在」 B-c); under the goal's other platform checks, that
 * look too (`CheckBaselineLine`, RS2), beside what each says of the time before the work.
 */
export function GoalAcceptanceSection({
  detail,
  gateNames,
  objectNames,
  absenceOperations,
  http,
  target = null,
}: GoalAcceptanceSectionProps) {
  const t = useT();
  const planChecks = detail.planRevision.plan.acceptance ?? [];
  // S11 GO18b: a review's steps read in the plan's order.
  const stepOrder = detail.planRevision.plan.steps.map((step) => step.key);
  const rounds = [...detail.acceptance.rounds].reverse();
  const [latest, ...older] = rounds;
  const aimed = aimedCheck(rounds, target);
  const cardRef = useRef<HTMLDivElement>(null);
  const aimedRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (target === null) return;
    const element = aimedRef.current ?? cardRef.current;
    element?.scrollIntoView?.({ block: aimedRef.current ? 'center' : 'start' });
    element?.focus({ preventScroll: true });
  }, [target]);
  const overridden = detail.acceptance.overriddenChecks;
  // Legacy 454: the requester's confirmation made from a Procedure's verify steps says which.
  const source = goalPlanSource(detail.revisions);
  const origin = (key: string) => confirmCheckOrigin(source, key, t);
  const reported = goalEndsReported(detail);
  const unrecorded = baselinesUnrecorded(detail);
  return (
    <DashboardCard
      title={t('验收', 'Acceptance')}
      titleInfo={infoTip('goalAcceptance', t)}
      data-testid="goal-acceptance"
    >
      <div className="stack goal-acceptance-body" ref={cardRef} tabIndex={-1}>
        {/* What the plan's checks leave to the requester's word; hints about a step's authority
            (S11 GO5c) are the steps card's. */}
        {planHintLines(
          detail.planRevision.hints.filter(
            (hint) =>
              !isStepAuthorityHint(hint) &&
              !isStepContractHint(hint) &&
              // RS2: what will be looked at before the work is news to who confirms; from then on
              // each check says how its look went.
              (hint.code !== 'acceptance_change_without_execution' || detail.status === 'proposed'),
          ),
          t,
          gateNames,
          goalHintStage(detail.status),
        ).map((line) => (
          <Notice key={line.key} tone="warn" testId="goal-plan-hint">
            {line.text}
          </Notice>
        ))}
        {overridden.length > 0 ? (
          <Notice tone="warn" testId="goal-overridden-checks">
            <div className="stack-s">
              <span>
                {t(
                  '请求人在下面这些检查没有通过时宣布了达成：',
                  'The requester declared the goal achieved while these checks had not passed:',
                )}
              </span>
              <ul>
                {overridden.map((check) => (
                  <li key={`${check.checkKey}-${check.round ?? 'none'}`} className="row-wrap">
                    <span className="mono">{check.checkKey}</span>
                    <span className="text-3">{checkKindLabel(check.kind, t)}</span>
                    <span>{overriddenStatusText(check.status, t)}</span>
                    {check.lastError ? (
                      <span className="text-3">{checkErrorLabel(check.lastError, t)}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          </Notice>
        ) : null}

        <div className="stack-s">
          <span className="section-title">{t('计划里的检查', 'Checks in the plan')}</span>
          {planChecks.length === 0 ? (
            <span className="text-small text-3" data-testid="goal-acceptance-implicit">
              {reported
                ? // C-006 TR3b (UX on #1721): never "the requester confirms" — no one is asked.
                  t(
                    '计划没有写验收检查：这是定时任务的只读运行，所有步骤完成后记为「已汇报」，不判达成与否，也不请请求人确认。',
                    'The plan names no check: a scheduled task’s read-only run, it is reported once every step is done — neither achieved nor not achieved, and the requester is not asked.',
                  )
                : t(
                    '计划没有写验收检查：所有步骤完成后，由请求人确认目标是否达成。',
                    'The plan names no check: once every step is done, the requester says whether the goal was achieved.',
                  )}
            </span>
          ) : (
            <ul className="stack-s">
              {planChecks.map((check) => (
                <li key={check.key} className="row-wrap" data-testid="goal-plan-check">
                  <span className="mono">{check.key}</span>
                  <span className="text-3 text-small">{checkKindLabel(check.kind, t)}</span>
                  <PlanCheckIntent check={check} unrecorded={unrecorded} />
                  <span>
                    {check.kind === 'review'
                      ? // Its criteria, points and line are just below (`ReviewDeclaration`).
                        reviewSubjectsSentence(check.subjects, stepOrder, t)
                      : planCheckSentence(check, gateNames, t, objectNames)}
                  </span>
                  <CheckOrigin text={origin(check.key)} />
                  {check.kind === 'observe_absent' && http ? (
                    <AbsenceBasis
                      http={http}
                      operation={absenceOperations?.get(absenceOperationKey(check.check))}
                    />
                  ) : null}
                  {check.kind === 'observe_absent' ? (
                    <AbsenceBaselineLine
                      baseline={absenceBaselineOf(detail, null, check.key)}
                      goalStatus={detail.status}
                      firstAttemptAt={goalFirstAttemptAt(detail)}
                    />
                  ) : null}
                  {isIntentCheck(check) ? (
                    <CheckBaselineLine check={check} detail={detail} />
                  ) : null}
                  {/* S11 GO18b: what the goal is judged by, criterion by criterion. */}
                  {check.kind === 'review' ? (
                    <ReviewDeclaration check={check} plan={detail.planRevision.plan} />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <ChecksLookedFirst detail={detail} />
          {unrecorded ? (
            <span className="text-small text-3" data-testid="goal-baselines-unrecorded">
              {t(
                '开工前的情况：未记录。这个目标确认的时候，平台还不在开工前先看验收检查。',
                'How things were before the work: not recorded. When this goal was confirmed, the platform did not look at the checks beforehand yet.',
              )}
            </span>
          ) : null}
        </div>

        {latest ? (
          <Round
            round={latest}
            aimed={aimed}
            aimedRef={aimedRef}
            awaitsRequester={detail.awaitingConfirmation}
            gateNames={gateNames}
            objectNames={objectNames}
            origin={origin}
            stepOrder={stepOrder}
            http={http}
            t={t}
          />
        ) : reported ? null : (
          // A reported run never starts one; the sentence above says so.
          <span className="text-small text-3" data-testid="goal-acceptance-not-started">
            {!unrecorded && planChecks.some((check) => checkIntent(check) !== null)
              ? t(
                  '还没开始验收：平台在开工前先看一次，所有步骤完成后再正式验收。',
                  'Verification has not started: the platform looks once before the work, and verifies once every step is done.',
                )
              : t(
                  '还没开始验收：所有步骤完成后，平台才做这些检查。',
                  'Verification has not started: the platform makes these checks once every step is done.',
                )}
          </span>
        )}
        {older.length > 0 ? (
          <details
            className="disclosure"
            open={older.some((round) => round.round === aimed?.round) || undefined}
          >
            <summary>
              {t(`更早的验收轮次（${older.length}）`, `Earlier rounds (${older.length})`)}
            </summary>
            <div className="disclosure-body stack">
              {older.map((round) => (
                <Round
                  key={round.round}
                  round={round}
                  aimed={aimed}
                  aimedRef={aimedRef}
                  awaitsRequester={false}
                  gateNames={gateNames}
                  objectNames={objectNames}
                  origin={origin}
                  stepOrder={stepOrder}
                  http={http}
                  t={t}
                />
              ))}
            </div>
          </details>
        ) : null}
      </div>
    </DashboardCard>
  );
}

/** RS2: what a check says of the time before the work. A goal the platform never looked at first is
 *  not judged by it, so it shows none but for an absence check, whose look is older. */
function PlanCheckIntent({
  check,
  unrecorded,
}: { readonly check: AcceptanceCheck; readonly unrecorded: boolean }) {
  const intent = checkIntent(check);
  if (intent === null || (unrecorded && isIntentCheck(check))) return null;
  return <CheckIntentTag intent={intent} />;
}

function overriddenStatusText(
  status: 'failed' | 'unavailable' | 'superseded' | 'not_run',
  t: Translate,
): string {
  switch (status) {
    case 'failed':
      return t('未通过', 'failed');
    case 'unavailable':
      return t('无法验收', 'could not be checked');
    case 'superseded':
      return t('那一轮先结束了，没有结论', 'its round ended first, with no result');
    case 'not_run':
      return t('当前计划没有跑过验收', 'never checked on the current plan');
  }
}

function Round({
  round,
  aimed,
  aimedRef,
  awaitsRequester,
  gateNames,
  objectNames,
  origin,
  stepOrder,
  http,
  t,
}: {
  readonly round: GoalAcceptanceRoundWire;
  readonly aimed: { readonly round: number; readonly checkKey: string } | null;
  readonly aimedRef: RefObject<HTMLLIElement>;
  /** Legacy 1065 (UX P3 on #1749): the run waits for its requester's word alone — given for the
   *  latest round only, whose pending `requester_confirm` then reads as that wait. */
  readonly awaitsRequester: boolean;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly objectNames: ReadonlyMap<string, string> | undefined;
  readonly origin: (checkKey: string) => string | null;
  readonly stepOrder: readonly string[];
  readonly http: CapabilityCaller | undefined;
  readonly t: Translate;
}) {
  return (
    <div className="stack-s" data-testid="goal-acceptance-round" data-round={round.round}>
      <span className="section-title">
        {t(
          `第 ${round.round} 轮验收（计划第 ${round.planRevision} 版）`,
          `Round ${round.round} (plan v${round.planRevision})`,
        )}
        <span className="text-3 text-small">
          {' · '}
          <time title={formatDateTime(round.openedAt)}>{formatRelative(round.openedAt, t)}</time>
        </span>
      </span>
      <ul className="stack-s">
        {round.checks.map((check) => (
          <CheckRow
            key={check.checkKey}
            check={check}
            aimedRef={
              aimed?.round === round.round && aimed.checkKey === check.checkKey ? aimedRef : null
            }
            awaitsRequester={awaitsRequester}
            gateNames={gateNames}
            objectNames={objectNames}
            origin={origin(check.checkKey)}
            stepOrder={stepOrder}
            http={http}
            t={t}
          />
        ))}
      </ul>
    </div>
  );
}

function CheckRow({
  check,
  aimedRef,
  awaitsRequester,
  gateNames,
  objectNames,
  origin,
  stepOrder,
  http,
  t,
}: {
  readonly check: GoalAcceptanceCheckWire;
  /** Set on the check a link came for. */
  readonly aimedRef: RefObject<HTMLLIElement> | null;
  readonly awaitsRequester: boolean;
  readonly gateNames: ReadonlyMap<string, string>;
  readonly objectNames: ReadonlyMap<string, string> | undefined;
  readonly origin: string | null;
  readonly stepOrder: readonly string[];
  readonly http: CapabilityCaller | undefined;
  readonly t: Translate;
}) {
  return (
    <li
      ref={aimedRef}
      tabIndex={aimedRef ? -1 : undefined}
      className={`stack-s${aimedRef ? ' goal-check-aimed' : ''}`}
      data-testid="goal-acceptance-check"
      data-check-key={check.checkKey}
    >
      <span className="row-wrap">
        <StatusChip
          machine="goalCheck"
          status={deriveGoalCheckStatus(check, awaitsRequester)}
          size="s"
        />
        <span className="mono">{check.checkKey}</span>
        <span className="text-3 text-small">{checkKindLabel(check.kind, t)}</span>
        <CheckOrigin text={origin} />
        {check.overridden ? (
          <span className="text-warn text-small">
            {t('被请求人推翻', 'Overridden by the requester')}
          </span>
        ) : null}
      </span>
      <span>{roundCheckSentence(check, gateNames, t, objectNames, stepOrder)}</span>
      <span className="row-wrap text-small text-3">
        {check.kind !== 'requester_confirm' ? (
          <span className="tabular">
            {t(`已试 ${check.attempts} 次`, `${check.attempts} attempt(s)`)}
          </span>
        ) : null}
        {check.nextAttemptAt ? (
          <span>
            {t('下次', 'next')}{' '}
            <time title={formatDateTime(check.nextAttemptAt)}>
              {formatRelative(check.nextAttemptAt, t)}
            </time>
          </span>
        ) : null}
        {check.settledAt ? (
          <span>
            {t('有结论于', 'settled')}{' '}
            <time title={formatDateTime(check.settledAt)}>
              {formatRelative(check.settledAt, t)}
            </time>
          </span>
        ) : null}
        {check.factId ? (
          <RouteLink
            href={auditHref({ nodeId: check.factId })}
            whenRefused="hide"
            testId="goal-check-fact"
          >
            {t('查看依据的事实', 'View the evidence fact')}
          </RouteLink>
        ) : null}
        {check.decisionId ? (
          <RouteLink
            href={auditHref({ nodeId: check.decisionId })}
            whenRefused="hide"
            testId="goal-check-decision"
          >
            {t('查看请求人的决定', 'View the requester’s decision')}
          </RouteLink>
        ) : null}
        {check.observationId ? (
          <span className="row-wrap">
            {t('观察', 'Observation')}
            <span className="mono">{shortId(check.observationId)}</span>
            <CopyButton
              value={check.observationId}
              label={t('复制观察 ID', 'Copy observation id')}
            />
          </span>
        ) : null}
      </span>
      {check.lastError ? (
        <span className="text-small text-danger">{checkErrorLabel(check.lastError, t)}</span>
      ) : null}
      {/* S11 GO18b: what the review came to, and how. */}
      {check.review ? (
        <ReviewOutcome review={check.review} stepOrder={stepOrder} http={http} />
      ) : null}
    </li>
  );
}

/** Legacy 454: which Procedure steps a requester's confirmation came from (`confirmCheckOrigin`). */
function CheckOrigin({ text }: { readonly text: string | null }) {
  if (text === null) return null;
  return (
    <span className="text-3 text-small" data-testid="goal-check-procedure-steps">
      {text}
    </span>
  );
}
